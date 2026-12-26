import {
  type CadDraft,
  type CadVariableStudio,
  OnshapeElementId,
  type OnshapeListedVariable,
  type OnshapeVariableTable,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** One of another document or version is fixed, and one with a configuration has other values for each. */
const ChangeableReference = Schema.Struct({
  referenceElementId: OnshapeElementId,
  referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  referenceVersionId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  configurationIdToValue: Schema.optionalKey(Schema.Null),
});
const decodeReference = Schema.decodeUnknownOption(ChangeableReference);

/** The tab of the Variable Studio a part's table comes from, or null when it cannot be changed from here. */
export const changeableStudioOf = ({
  variableStudioReference,
}: OnshapeVariableTable): CadVariableStudio["elementId"] | null =>
  Option.match(decodeReference(variableStudioReference), {
    onNone: () => null,
    onSome: ({ referenceElementId }) => referenceElementId,
  });

/** How Onshape writes a finished length or angle, such as `0.07 meter`. */
const FINISHED = /^(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?) (meter|radian)$/;
const PER_UNIT = { meter: [1000, "mm"], radian: [180 / Math.PI, "deg"] } as const;

/**
 * What a listed variable is, as people type it. One without an expression is its value, such as `70 mm`.
 * Null when Onshape gives neither.
 */
export const expressionOf = ({
  expression,
  value,
}: Pick<OnshapeListedVariable, "expression" | "value">): string | null => {
  if (expression !== null || value === null) return expression;
  const [, amount, unit] = FINISHED.exec(value) ?? [];
  if (unit !== "meter" && unit !== "radian") return value;
  const [factor, name] = PER_UNIT[unit];
  // 0.07 * 1000 is a little more than 70.
  return `${Number((Number(amount) * factor).toPrecision(12))} ${name}`;
};

const REFERENCE = /#([A-Za-z_]\w*)/g;
const namesIn = (expression: string) =>
  Array.from(expression.matchAll(REFERENCE), ([, name]) => name!);

/**
 * The variables of a part's table whose value may be an old one, because the draft changes a Variable Studio
 * that can be inside this one. Onshape does not say where a row without an expression is from.
 */
export const outdatedNames = (
  { variableStudios, variableChanges }: Pick<CadDraft, "variableStudios" | "variableChanges">,
  table: OnshapeVariableTable,
): ReadonlySet<string> => {
  const outdated = new Set<string>();
  const tab = changeableStudioOf(table);
  // Of a whole table, every row is known.
  if (variableStudios.some(({ elementId }) => elementId === tab)) return outdated;
  const changed = new Set<string>();
  for (const { elementId, variables } of variableStudios) {
    const reached = new Set<string>();
    for (const { name, expression } of variables)
      if (
        variableChanges.some((one) => one.elementId === elementId && one.name === name) ||
        namesIn(expression).some((used) => reached.has(used))
      )
        reached.add(name);
    for (const name of reached) changed.add(name);
  }
  for (const { name, expression } of table.variables)
    if (
      expression === null
        ? changed.has(name)
        : namesIn(expression).some((used) => outdated.has(used))
    )
      outdated.add(name);
  return outdated;
};
