import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";

import { isObject } from "./feature.ts";
import type { CadEdit } from "./tools.ts";

/** What keeps a person from changing this sketch by hand, or null. */
const looseness = ({ entities, constraints }: OnshapeFeature) => {
  if (!Array.isArray(entities) || entities.length === 0) return null;
  const list = Array.isArray(constraints) ? constraints : [];
  if (list.length === 0) return "no constraints";
  const isDimension = (constraint: (typeof list)[number]) =>
    isObject(constraint) &&
    Array.isArray(constraint.parameters) &&
    constraint.parameters.some((one) => isObject(one) && typeof one.expression === "string");
  return list.some(isDimension) ? null : "no dimension";
};

/** One line about the new sketches that got their constraints from Weaver. */
export const heldSketches = (
  edits: ReadonlyArray<CadEdit>,
  operations: ReadonlyArray<CadOperation>,
): string | null => {
  const isBare = (constraints: unknown) => !Array.isArray(constraints) || constraints.length === 0;
  const bare = new Set(
    edits.flatMap((edit) =>
      edit.action === "add" && isBare(edit.feature.constraints) ? [edit.feature.featureId] : [],
    ),
  );
  const held = operations.flatMap((one) =>
    one._tag === "add-feature" &&
    bare.has(one.feature.featureId) &&
    !isBare(one.feature.constraints)
      ? [`"${shownName(one.feature)}" (${one.feature.featureId})`]
      : [],
  );
  return held.length === 0
    ? null
    : `Weaver added constraints for ends that meet and lines that are exactly horizontal or vertical to ${held.join(", ")}.`;
};

/** One line about the new sketches that fall apart, or keep their size, when somebody changes them by hand. */
export const looseSketches = (operations: ReadonlyArray<CadOperation>): string | null => {
  const drawn = operations.flatMap((one) =>
    one._tag === "add-feature" && one.feature.featureType === "newSketch" ? [one.feature] : [],
  );
  const loose = drawn.flatMap((sketch) => {
    const why = looseness(sketch);
    return why === null ? [] : [`"${shownName(sketch)}" (${sketch.featureId}) has ${why}`];
  });
  return loose.length === 0
    ? null
    : `${loose.length} of ${drawn.length} new sketches are hard to change by hand: ${loose.join(", ")}.`;
};
