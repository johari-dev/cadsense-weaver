import {
  type CadDraft,
  type CadVariableChange,
  type CadVariableStudio,
  OnshapeElementId,
  type OnshapeVariableTable,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { TableVariable } from "../local/buildDraft.ts";
import { sameJson } from "./featureList.ts";

type Studios = ReadonlyArray<CadVariableStudio>;
type Changes = ReadonlyArray<CadVariableChange>;

/** One of another document or version is fixed, and one with a configuration has other values for each. */
const ChangeableReference = Schema.Struct({
  referenceElementId: OnshapeElementId,
  referenceDocumentId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  referenceVersionId: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
  configurationIdToValue: Schema.optionalKey(Schema.Null),
});
const decodeReference = Schema.decodeUnknownOption(ChangeableReference);
/** The tab of the Variable Studio a part's table comes from, or null when it cannot be changed from here. */
export const changeableStudioOf = ({ variableStudioReference }: OnshapeVariableTable) =>
  Option.match(decodeReference(variableStudioReference), {
    onNone: () => null,
    onSome: ({ referenceElementId }) => referenceElementId,
  });

/**
 * `changes` by table and then in the order of the rows, without those that change nothing, so that equal drafts are
 * equal. Null when one is empty, is for a row that does not exist, or is there twice.
 */
export const variableChangesOn = (studios: Studios, changes: Changes): Changes | null => {
  const wanted = new Map(changes.map((change) => [`${change.elementId} ${change.name}`, change]));
  if (wanted.size < changes.length) return null;
  // Onshape may list the tables in another order next time.
  const byId = studios.toSorted((a, b) => (a.elementId < b.elementId ? -1 : 1));
  const known = byId.flatMap(({ elementId, variables }) =>
    variables.flatMap(({ name, expression: before }) => {
      const change = wanted.get(`${elementId} ${name}`);
      return change === undefined
        ? []
        : [{ elementId, name, expression: change.expression.trim(), before }];
    }),
  );
  if (known.length < changes.length || known.some(({ expression }) => expression === ""))
    return null;
  return known
    .filter(({ expression, before }) => expression !== before.trim())
    .map(({ before: _before, ...change }) => change);
};

/** Whether `now` has all these tables as they are here, so that a value changed on them still fits. */
export const hasSameTables = (now: Studios, tables: Studios) => {
  const rowsIn = (studios: Studios, tab: OnshapeElementId) =>
    studios
      .find(({ elementId }) => elementId === tab)
      ?.variables.map(({ name, type, expression }) => ({
        name,
        type,
        expression: expression.trim(),
      }));
  return tables.every(({ elementId }) =>
    sameJson(rowsIn(now, elementId), rowsIn(tables, elementId)),
  );
};

const REFERENCE = /#([A-Za-z_]\w*)/g;

/**
 * What the part gets from Variable Studios, for a rebuild on this computer. Its own variables are features.
 * A value that no change reaches is the one
 * Onshape worked out. The others are worked out here, row by row, under names that no feature can mean:
 * the part may not have all the rows they need.
 */
export const insertedVariables = ({
  variableTables,
  variableStudios,
  variableChanges,
}: Pick<
  CadDraft,
  "variableTables" | "variableStudios" | "variableChanges"
>): ReadonlyArray<TableVariable> => {
  const inTable = (elementId: string, name: string) => `${name}_${elementId}`;
  const changed = new Map(
    variableChanges.map(({ elementId, name, expression }) => [
      inTable(elementId, name),
      expression,
    ]),
  );
  /** The rows that a change reaches. */
  const reached = new Set<string>();
  const rows = variableStudios.flatMap(({ elementId, variables }) =>
    variables.map(({ name, type, expression: before, value }) => {
      const row = inTable(elementId, name);
      const expression = changed.get(row) ?? before;
      const needs = Array.from(expression.matchAll(REFERENCE), ([, other]) =>
        inTable(elementId, other!),
      );
      if (!changed.has(row) && !needs.some((other) => reached.has(other)))
        return { row, needs: [], variable: { name: row, value } };
      reached.add(row);
      const formula = expression.replaceAll(
        REFERENCE,
        (_reference, other: string) => `#${inTable(elementId, other)}`,
      );
      return { row, needs, variable: { name: row, formula, type, shownAs: name } };
    }),
  );
  const inserted = variableTables.flatMap((table) => {
    if (!table.variableStudioReference) return [];
    const elementId = changeableStudioOf(table);
    return table.variables.map(({ name, type, value }): TableVariable => {
      const row = elementId === null ? "" : inTable(elementId, name);
      return reached.has(row) ? { name, formula: `#${row}`, type, shownAs: name } : { name, value };
    });
  });
  // One that the part does without may hold what cannot be worked out here. A row needs only earlier ones.
  const needed = new Set(
    inserted.flatMap((variable) => ("formula" in variable ? variable.formula.slice(1) : [])),
  );
  for (const { row, needs } of rows.toReversed())
    if (needed.has(row)) for (const other of needs) needed.add(other);
  return [...rows.flatMap(({ row, variable }) => (needed.has(row) ? variable : [])), ...inserted];
};
