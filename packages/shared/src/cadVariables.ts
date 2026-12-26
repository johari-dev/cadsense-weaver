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

/** A variable in an expression, such as `#width`. Its name can have letters of any language. */
export const VARIABLE_REFERENCE = /#([\p{L}_][\p{L}\p{N}_]*)/gu;
const namesIn = (expression: string) =>
  Array.from(expression.matchAll(VARIABLE_REFERENCE), ([, name]) => name!);

/**
 * The variables of a part's table that may come to something else with the draft's new values, and nobody
 * here can say what. A Variable Studio can have the changed one inside, however deep, and Onshape shows
 * neither that nor how such a row is worked out. So only a row that needs nothing out of sight is certain.
 */
export const uncertainNames = (
  { variableStudios, variableChanges }: Pick<CadDraft, "variableStudios" | "variableChanges">,
  table: OnshapeVariableTable,
): ReadonlySet<string> => {
  const { variableStudioReference: reference } = table;
  const tab = changeableStudioOf(table);
  const isFixed =
    typeof reference === "object" &&
    reference !== null &&
    "referenceVersionId" in reference &&
    Boolean(reference.referenceVersionId);
  // Of a whole table every row is known, and a version of one never changes.
  if (
    variableChanges.length === 0 ||
    isFixed ||
    variableStudios.some(({ elementId }) => elementId === tab)
  )
    return new Set();
  const certain = new Set<string>();
  for (const { name, expression } of table.variables)
    if (expression !== null && namesIn(expression).every((used) => certain.has(used)))
      certain.add(name);
    else certain.delete(name);
  return new Set(table.variables.map(({ name }) => name).filter((name) => !certain.has(name)));
};
