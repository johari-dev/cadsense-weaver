import type { CadDraft, CadVariableChange, CadVariableStudio } from "@t3tools/contracts";

import { isJsonObject } from "../batch/sameFeatureJson.ts";
import type { TableVariable } from "../local/buildDraft.ts";
import { sameJson } from "./featureList.ts";

type Studios = ReadonlyArray<CadVariableStudio>;
type Changes = ReadonlyArray<CadVariableChange>;

/**
 * `changes` in the order of the rows, without those that change nothing, so that equal drafts are
 * equal. Null when one is empty, is for a row that does not exist, or is there twice.
 */
export const variableChangesOn = (studios: Studios, changes: Changes): Changes | null => {
  const wanted = new Map(changes.map((change) => [`${change.elementId} ${change.name}`, change]));
  if (wanted.size < changes.length) return null;
  const known = studios.flatMap(({ elementId, variables }) =>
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
    .filter(({ expression, before }) => expression !== before)
    .map(({ before: _before, ...change }) => change);
};

/** Whether values changed on one of them would change the same thing on the other. */
export const sameTables = (left: Studios, right: Studios) => {
  const rows = (studios: Studios) =>
    studios.map(({ elementId, variables }) => ({
      elementId,
      variables: variables.map(({ name, type, expression }) => ({ name, type, expression })),
    }));
  return sameJson(rows(left), rows(right));
};

const REFERENCE = /#([A-Za-z_]\w*)/g;

/**
 * What the part gets from Variable Studios with the draft's changes, for a rebuild on this computer. Its
 * own variables are listed beside the tables, but those are features here, and only count from their
 * place in the list on.
 *
 * Without changes these are the values Onshape worked out. A table with changes is worked out here, row
 * by row, under names that no feature can mean, because the part may not have all of its variables.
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
  const workedOut = new Set<string>();
  const rows = variableStudios
    .filter(({ elementId }) => variableChanges.some((change) => change.elementId === elementId))
    .flatMap(({ elementId, variables }) => {
      const reached = new Set<string>();
      return variables.map(({ name, expression: before, value }): TableVariable => {
        const row = inTable(elementId, name);
        workedOut.add(row);
        const change = changed.get(row);
        const expression = change ?? before;
        const refersToChange = Array.from(expression.matchAll(REFERENCE)).some(([, other]) =>
          reached.has(other!),
        );
        if (change === undefined && !refersToChange) return { name: row, value };
        reached.add(name);
        const formula = expression.replaceAll(
          REFERENCE,
          (_reference, other: string) => `#${inTable(elementId, other)}`,
        );
        return { name: row, formula, shownAs: name };
      });
    });
  const inserted = variableTables.flatMap(({ variableStudioReference, variables }) => {
    if (!isJsonObject(variableStudioReference)) return [];
    const elementId = String(variableStudioReference.referenceElementId);
    return variables.map(({ name, value }): TableVariable => {
      const row = inTable(elementId, name);
      return workedOut.has(row) ? { name, formula: `#${row}`, shownAs: name } : { name, value };
    });
  });
  return [...rows, ...inserted];
};
