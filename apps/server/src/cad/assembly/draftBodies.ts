import type { CadModelHeader, CadPlaceablePart, OnshapeFeatureId } from "@t3tools/contracts";

/**
 * The bodies of a draft's shape, each under a name that outlives a rebuild, and that Onshape's own shape of
 * the draft gives too: the earliest feature that made any of its faces, and its number among those of that
 * feature. A body is left out when nobody knows what made it.
 */
export function draftBodies(
  { parts }: Pick<CadModelHeader, "parts">,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
) {
  const rank = new Map(buildOrder.map((featureId, at) => [featureId, at]));
  const made = new Map<OnshapeFeatureId, number>();
  return parts.flatMap(({ partId, name, faceFeatureIds }) => {
    const [madeBy] = faceFeatureIds
      .flat()
      .filter((featureId) => rank.has(featureId))
      .toSorted((a, b) => rank.get(a)! - rank.get(b)!);
    if (madeBy === undefined) return [];
    const nth = made.get(madeBy) ?? 0;
    made.set(madeBy, nth + 1);
    const part = { _tag: "draft", madeBy, nth } satisfies CadPlaceablePart;
    return [{ partId, name, part }];
  });
}
