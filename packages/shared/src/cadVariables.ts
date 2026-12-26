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

const TabReference = Schema.Struct({
  referenceElementId: OnshapeElementId,
  referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeTabReference = Schema.decodeUnknownOption(TabReference);

/** The tab of a table that comes from this document, also when it cannot be changed from here. Else null. */
export const studioInDocument = (
  { variableStudioReference }: OnshapeVariableTable,
  documentId: string,
): CadVariableStudio["elementId"] | null =>
  Option.match(decodeTabReference(variableStudioReference), {
    onNone: () => null,
    onSome: ({ referenceElementId, referenceDocumentId }) =>
      (referenceDocumentId || documentId) === documentId ? referenceElementId : null,
  });

/** How Onshape writes a finished length or angle, such as `0.07 meter`. */
const FINISHED = /^(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?) (meter|radian)$/;
const PER_UNIT = { meter: [1000, "mm"], radian: [180 / Math.PI, "deg"] } as const;

/** Copies from an older version of Weaver can have an empty one where Onshape gave none. */
const hasExpression = <Row extends { readonly expression: string | null }>(
  row: Row,
): row is Row & { readonly expression: string } => (row.expression ?? "").trim() !== "";

/**
 * What a listed variable is, as people type it. One without an expression is its value, such as `70 mm`.
 * Null when Onshape gives neither.
 */
export const expressionOf = ({
  expression,
  value,
}: Pick<OnshapeListedVariable, "expression" | "value">): string | null => {
  if (hasExpression({ expression })) return expression;
  if (value === null) return null;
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
  for (const row of table.variables)
    if (hasExpression(row) && namesIn(row.expression).every((used) => certain.has(used)))
      certain.add(row.name);
    else certain.delete(row.name);
  return new Set(table.variables.map(({ name }) => name).filter((name) => !certain.has(name)));
};

/**
 * What to calculate with for a listed variable. Its formula may use a row that the part does not have, or
 * that is called like something else in the part, so the value Onshape worked out comes first.
 */
export const knownValueOf = (row: OnshapeListedVariable): string | null =>
  row.value ?? (hasExpression(row) && namesIn(row.expression).length === 0 ? row.expression : null);
