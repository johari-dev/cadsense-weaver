import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";

import { inputsOf, isObject } from "./feature.ts";

const MAX_NAME = 60;
/** Both lines together stay well below what an answer may have. */
const MAX_LIST = 350;

const called = (sketch: OnshapeFeature) => {
  const name = shownName(sketch);
  return `"${name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name}"`;
};

/** The first of them that fit, whole, and how many more there are. */
const listed = (entries: ReadonlyArray<string>) => {
  let length = 0;
  const cut = entries.findIndex((one, at) => (length += one.length + 2) > MAX_LIST && at > 0);
  return cut === -1
    ? entries.join(", ")
    : `${entries.slice(0, cut).join(", ")}, and ${entries.length - cut} more`;
};

/** What keeps a person from changing this sketch by hand, or null. */
const looseness = ({ entities, constraints }: OnshapeFeature) => {
  // Points alone have no size, and nothing that falls apart.
  const curves = Array.isArray(entities)
    ? entities
        .filter(isObject)
        .filter(({ btType }) => typeof btType === "string" && btType.startsWith("BTMSketchCurve"))
    : [];
  if (curves.length === 0) return null;
  const list = Array.isArray(constraints) ? constraints.filter(isObject) : [];
  if (list.length === 0) return "no constraints";
  const inputs = list.flatMap(({ parameters }) => [...inputsOf(parameters)]);
  const hasDimension = inputs.some(
    ([id, { expression }]) =>
      typeof expression === "string" &&
      expression.trim() !== "" &&
      // Where the dimension's label is drawn.
      !id.startsWith("label"),
  );
  // One thing outside the sketch gives it a place. Two, or a projected edge, can give it its size too.
  const followsOthers =
    list.some(({ constraintType }) => constraintType === "PROJECTED") ||
    inputs.filter(([id]) => id.startsWith("external")).length > 1;
  return hasDimension || followsOthers ? null : "no dimension";
};

/** One line about the sketches that got constraints from Weaver, as they are after the edit. */
export const heldSketches = (
  held: ReadonlySet<string>,
  features: ReadonlyArray<OnshapeFeature>,
): string | null => {
  const lines = features.flatMap((sketch) => {
    if (!held.has(sketch.featureId) || !Array.isArray(sketch.constraints)) return [];
    const kinds = new Set(
      sketch.constraints.filter(isObject).map(({ constraintType }) => String(constraintType)),
    );
    return [`${called(sketch)} (${sketch.featureId}: ${[...kinds].join(", ")})`];
  });
  return lines.length === 0
    ? null
    : `Weaver added constraints that already hold as drawn to ${listed(lines)}.`;
};

/**
 * One line about the new sketches that fall apart, or keep their size, when somebody changes them by hand.
 * `features` are those after the edit, because a later step of it may change or delete what it drew.
 */
export const looseSketches = (
  operations: ReadonlyArray<CadOperation>,
  features: ReadonlyArray<OnshapeFeature>,
): string | null => {
  const added = new Set(
    operations.flatMap((one) => (one._tag === "add-feature" ? [one.feature.featureId] : [])),
  );
  const drawn = features.filter(
    ({ featureId, featureType }) => featureType === "newSketch" && added.has(featureId),
  );
  const loose = drawn.flatMap((sketch) => {
    const why = looseness(sketch);
    return why === null ? [] : [`${called(sketch)} (${sketch.featureId}) has ${why}`];
  });
  return loose.length === 0
    ? null
    : `${loose.length} of ${drawn.length} new sketches are hard to change by hand: ${listed(loose)}.`;
};
