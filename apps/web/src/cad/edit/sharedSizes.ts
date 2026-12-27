import type { CadDraft, CadVariableChange, CadVariableStudio } from "@t3tools/contracts";

import type { FeatureSize } from "./cadFeatures";

type Studios = ReadonlyArray<CadVariableStudio>;
type Changes = ReadonlyArray<CadVariableChange>;
type Tab = CadVariableStudio["elementId"];

/** A new value for a size in a Variable Studio, as a person reads it. */
export interface ValueChange {
  readonly elementId: Tab;
  /** Null when the draft no longer has the table. */
  readonly table: string | null;
  readonly name: string;
  /** Null on either side when the table has no such size there. */
  readonly from: string | null;
  readonly to: string | null;
}

const inChanges = (changes: Changes, elementId: Tab, name: string) =>
  changes.find((change) => change.elementId === elementId && change.name === name)?.expression;

/** What a size in a table is in the draft, or null when the table has no such row. */
export const sharedValue = (
  { variableStudios, variableChanges }: Pick<CadDraft, "variableStudios" | "variableChanges">,
  elementId: Tab,
  name: string,
): string | null => {
  const synced = variableStudios
    .find((studio) => studio.elementId === elementId)
    ?.variables.find((variable) => variable.name === name)?.expression;
  return synced === undefined ? null : (inChanges(variableChanges, elementId, name) ?? synced);
};

/** What differs between two lists of new values. Without `before`, everything the draft changes. */
export const valueChanges = (
  studios: Studios,
  after: Changes,
  before: Changes = [],
): ReadonlyArray<ValueChange> => {
  const keys = new Map(
    [...after, ...before].map(({ elementId, name }) => [
      `${elementId} ${name}`,
      { elementId, name },
    ]),
  );
  return [...keys.values()].flatMap(({ elementId, name }): ValueChange[] => {
    const at = (changes: Changes) =>
      inChanges(changes, elementId, name) ??
      sharedValue({ variableStudios: studios, variableChanges: [] }, elementId, name);
    const from = at(before);
    const to = at(after);
    if (from === to) return [];
    const table = studios.find((studio) => studio.elementId === elementId)?.name ?? null;
    return [{ elementId, table, name, from, to }];
  });
};

/** The draft's list with one value replaced. The server drops the ones that change nothing. */
export const withValue = (changes: Changes, change: CadVariableChange): Changes => [
  ...changes.filter(
    ({ elementId, name }) => elementId !== change.elementId || name !== change.name,
  ),
  change,
];

/** The inputs of a variable feature, so that a size in a table is typed by the same rules. */
const PARAMETERS: Readonly<Record<string, string>> = {
  LENGTH: "lengthValue",
  ANGLE: "angleValue",
  NUMBER: "numberValue",
};

/** The rows of a table as the draft has them, in the table's order. */
export const sharedSizes = (
  { variableChanges }: Pick<CadDraft, "variableChanges">,
  { elementId, variables }: CadVariableStudio,
) =>
  variables.map(({ name, type, expression: was, description }) => {
    const size: FeatureSize = {
      key: name,
      label: "value",
      parameterId: PARAMETERS[type] ?? "anyValue",
      expression: inChanges(variableChanges, elementId, name) ?? was,
    };
    return { name, was, size, description };
  });
