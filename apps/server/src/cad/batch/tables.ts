import type { CadConflict, CadVariableChange, CadVariableStudio } from "@t3tools/contracts";

import { sameJson } from "../mirror/featureList.ts";

type Studios = ReadonlyArray<CadVariableStudio>;
type Changes = ReadonlyArray<CadVariableChange>;

const rowIn = (
  studios: Studios,
  { elementId, name }: Pick<CadVariableChange, "elementId" | "name">,
) =>
  studios
    .find((studio) => studio.elementId === elementId)
    ?.variables.find((variable) => variable.name === name);
const isSame = (left: string, right: string) => left.trim() === right.trim();

/** What main has done to the same variables since the tables in `base` were read. */
export const findValueConflicts = (input: {
  readonly base: Studios;
  readonly main: Studios;
  readonly changes: Changes;
}): ReadonlyArray<CadConflict> =>
  input.changes.flatMap((change): ReadonlyArray<CadConflict> => {
    const [base, main] = [rowIn(input.base, change), rowIn(input.main, change)];
    const isUntouched =
      base !== undefined &&
      main !== undefined &&
      main.type === base.type &&
      isSame(main.expression, base.expression);
    // Both sides wanted the same.
    if (isUntouched || (main !== undefined && isSame(main.expression, change.expression)))
      return [];
    const { elementId, name, expression: local } = change;
    const table = input.base.find((studio) => studio.elementId === elementId)?.name ?? "";
    return [{ _tag: "variable-value", table, name, local, main: main?.expression ?? null }];
  });

/** Main's tables with the draft's values in them. Everything else stays as main has it. */
export const withValues = (main: Studios, changes: Changes): Studios =>
  main.map((studio) => ({
    ...studio,
    variables: studio.variables.map((variable) => {
      const change = changes.find(
        ({ elementId, name }) => elementId === studio.elementId && name === variable.name,
      );
      return change === undefined || isSame(change.expression, variable.expression)
        ? variable
        : { ...variable, expression: change.expression };
    }),
  }));

/** Whether a write can give every row back. It replaces them all, so an empty one would be lost. */
export const hasAllExpressions = ({ variables }: Pick<CadVariableStudio, "variables">) =>
  variables.every(({ expression }) => expression.trim() !== "");

/** The rows as Onshape takes them. It works out `value` itself. */
export const rowsToSend = ({ variables }: CadVariableStudio) =>
  variables.map(({ value: _value, ...row }) => row);

/** Whether two tables say the same. The finished values can differ in how they are written. */
export const sameRows = (left: CadVariableStudio, right: CadVariableStudio) => {
  const rows = (studio: CadVariableStudio) =>
    rowsToSend(studio).map((row) => ({ ...row, expression: row.expression.trim() }));
  return sameJson(rows(left), rows(right));
};

/** Whether these tables have every value of the draft. */
export const holdsValues = (studios: Studios, changes: Changes) =>
  changes.every((change) => {
    const row = rowIn(studios, change);
    return row !== undefined && isSame(row.expression, change.expression);
  });
