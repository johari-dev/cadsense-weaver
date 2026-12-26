import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";

import { isObject } from "./feature.ts";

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
