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
  /** A sum, which needs brackets inside a product. */
  readonly isSum: boolean;
}

/** Reads a length. `lengths` has the variables in meters. Throws a message for the agent. */
export const readFormula = (text: string, lengths: ReadonlyMap<string, number>): Formula => {
  const tokens: Array<string> = [];
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.trimEnd().length;) {
    const found = TOKEN.exec(text);
    if (found === null) throw new Error(`"${text}" is no length`);
    tokens.push(found[0].trim());
  }
  let at = 0;
  const inBrackets = ({ text: one, isSum }: Term) => (isSum ? `(${one})` : one);
  const asLength = (term: Term): Term =>
    term.isLength
      ? term
      : /^[\d.]+$/.test(term.text)
        ? { ...term, text: `${term.text} mm`, isLength: true }
        : { ...term, text: `${inBrackets(term)} * 1 mm`, isLength: true, isSum: false };
  const factor = (): Term => {
    const token = tokens[at++];
    if (token === "-") {
      const term = factor();
      return { ...term, text: `-${inBrackets(term)}`, value: -term.value };
    }
    if (token === "(") {
      const inside = sum();
      if (tokens[at++] !== ")") throw new Error(`a bracket in "${text}" does not close`);
      return inside;
    }
    if (token?.startsWith("#")) {
      const meters = lengths.get(token.slice(1));
      if (meters === undefined) throw new Error(`there is no length ${token}`);
      return { text: token, value: meters * 1000, isLength: true, isPlain: false, isSum: false };
    }
    if (token === undefined || !/^[\d.]/.test(token)) throw new Error(`"${text}" is no length`);
    const meters = METERS.get(tokens[at] ?? "");
    const written = meters === undefined ? token : `${token} ${tokens[at++]}`;
    return {
      text: written,
      value: Number(token) * (meters === undefined ? 1 : meters * 1000),
      isLength: meters !== undefined,
      isPlain: true,
      isSum: false,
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
        text: `${inBrackets(left)} ${operator} ${inBrackets(right)}`,
        value: operator === "*" ? left.value * right.value : left.value / right.value,
        isLength: left.isLength || right.isLength,
        isPlain: left.isPlain && right.isPlain,
        isSum: false,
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
        text: `${one.text} ${operator} ${operator === "-" ? inBrackets(other) : other.text}`,
        value: operator === "+" ? one.value + other.value : one.value - other.value,
        isLength,
        isPlain: one.isPlain && other.isPlain,
        isSum: true,
      };
    }
    return left;
  };
  const read = asLength(sum());
  if (at < tokens.length || !Number.isFinite(read.value)) throw new Error(`"${text}" is no length`);
  return read.isPlain ? plain(read.value) : { text: read.text, mm: read.value, isPlain: false };
};

const grouped = ({ text, isPlain }: Formula) =>
  isPlain || !/ [-+] /.test(text) ? text : `(${text})`;
export const plus = (a: Formula, b: Formula): Formula =>
  a.isPlain && b.isPlain
    ? plain(a.mm + b.mm)
    : a.isPlain && a.mm === 0
      ? b
      : b.isPlain && b.mm === 0
        ? a
        : { text: `${a.text} + ${b.text}`, mm: a.mm + b.mm, isPlain: false };
/** `by` is a mere number. */
export const times = (a: Formula, by: number): Formula =>
  a.isPlain || by === 0
    ? plain(a.mm * by)
    : by === 1
      ? a
      : { text: `${grouped(a)} * ${numberText(by)}`, mm: a.mm * by, isPlain: false };
export const minus = (a: Formula, b: Formula): Formula => {
  if (b.isPlain) return plus(a, plain(-b.mm));
  const isAlone = a.isPlain && a.mm === 0;
  // Two signs in a row are none.
  const isTwice = isAlone && /^-[^-+]*$/.test(b.text);
  const written = isTwice
    ? b.text.slice(1)
    : isAlone
      ? `-${grouped(b)}`
      : `${a.text} - ${grouped(b)}`;
  return { text: written, mm: a.mm - b.mm, isPlain: false };
};
