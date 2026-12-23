import type { CadOperation, OnshapeFeature, OnshapeFeatureId } from "@t3tools/contracts";
import * as Result from "effect/Result";

type Features = ReadonlyArray<OnshapeFeature>;

/** Compares JSON by value. Key order does not matter, and neither does `-0`, which JSON text cannot hold. */
export const sameJson = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftEntries = Object.entries(left);
  const rightValues = new Map(Object.entries(right));
  return (
    leftEntries.length === rightValues.size &&
    leftEntries.every(
      ([key, value]) => rightValues.has(key) && sameJson(value, rightValues.get(key)),
    )
  );
};

/** Why `working` cannot be a draft of `base`, or null when it can. */
export const workingListProblem = (base: Features, working: Features): string | null => {
  const byId = new Map<OnshapeFeatureId, OnshapeFeature>();
  for (const feature of working) {
    const twin = byId.get(feature.featureId);
    if (twin)
      return `"${twin.name}" and "${feature.name}" share the id ${feature.featureId}. Give the new one an id of its own.`;
    byId.set(feature.featureId, feature);
  }
  const position = new Map(base.map((feature, index) => [feature.featureId, index]));
  let last = -1;
  for (const feature of working) {
    const index = position.get(feature.featureId);
    if (index === undefined) continue;
    if (index < last)
      return `"${feature.name}" moved. Features that came from Onshape must stay in their original order.`;
    last = index;
  }
  return null;
};

/**
 * What turns `base` into `working`. Adds and updates come first, in build order, so an added feature
 * exists before one that refers to it. Deletes follow, last feature first, so nothing that is
 * kept still refers to a feature when it goes.
 */
export const diffFeatures = (base: Features, working: Features): ReadonlyArray<CadOperation> => {
  const before = new Map(base.map((feature) => [feature.featureId, feature]));
  const kept = new Set(working.map((feature) => feature.featureId));
  return [
    ...working.flatMap((feature, index): CadOperation[] => {
      const original = before.get(feature.featureId);
      if (original === undefined)
        return [
          {
            _tag: "add-feature",
            feature,
            afterFeatureId: working[index - 1]?.featureId ?? null,
          },
        ];
      return sameJson(original, feature) ? [] : [{ _tag: "update-feature", feature }];
    }),
    ...base
      .filter((feature) => !kept.has(feature.featureId))
      .toReversed()
      .map(({ featureId }): CadOperation => ({ _tag: "delete-feature", featureId })),
  ];
};

/** Runs the operations in order. Fails without a result if any of them does not fit. */
export const applyOperations = (
  features: Features,
  operations: ReadonlyArray<CadOperation>,
): Result.Result<Features, "unknown-feature" | "invalid-edit"> => {
  const next = [...features];
  const indexOf = (featureId: OnshapeFeatureId) =>
    next.findIndex((feature) => feature.featureId === featureId);
  for (const operation of operations) {
    if (operation._tag === "add-feature") {
      if (indexOf(operation.feature.featureId) !== -1) return Result.fail("invalid-edit");
      const after = operation.afterFeatureId === null ? -1 : indexOf(operation.afterFeatureId);
      if (operation.afterFeatureId !== null && after === -1) return Result.fail("unknown-feature");
      next.splice(after + 1, 0, operation.feature);
      continue;
    }
    const index = indexOf(
      operation._tag === "update-feature" ? operation.feature.featureId : operation.featureId,
    );
    if (index === -1) return Result.fail("unknown-feature");
    if (operation._tag === "update-feature") next[index] = operation.feature;
    else next.splice(index, 1);
  }
  return Result.succeed(next);
};
