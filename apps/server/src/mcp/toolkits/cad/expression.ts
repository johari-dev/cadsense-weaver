/** Units and constants Onshape accepts in an expression, in the spellings it documents. */
const WORDS = new Set(
  `mm cm m in ft yd millimeter millimeters centimeter centimeters meter meters inch inches foot feet
   yard yards deg degree degrees rad radian radians g kg gram grams kilogram kilograms oz ounce ounces
   lb pound pounds N newton newtons lbf kgf Pa kPa MPa GPa pascal psi ksi s sec second seconds min
   minute minutes hr hour hours unitless PI true false undefined`.split(/\s+/),
);
const TOKEN =
  /\s*(?:(?<number>(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|#(?<variable>[A-Za-z_]\w*)|(?<word>[A-Za-z_]\w*)|(?<string>"(?:[^"\\]|\\.)*")|(?<operator>&&|\|\||\?\?|==|!=|<=|>=|[-+*/%^~<>!?:.,()[\]]))/y;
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
