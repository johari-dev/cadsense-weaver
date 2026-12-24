import type { CadModelHeader, CadPlaceablePart, OnshapeFeatureId } from "@t3tools/contracts";

/** The smallest box around something, in meters. */
export interface Box {
  readonly min: ReadonlyArray<number>;
  readonly max: ReadonlyArray<number>;
}

/** The box around another one after a transform, which is too large if that turns it. */
export const boxAt = (transform: ReadonlyArray<number>, { min, max }: Box): Box => {
  const corners = [min[0]!, max[0]!].flatMap((x) =>
    [min[1]!, max[1]!].flatMap((y) =>
      [min[2]!, max[2]!].map((z) =>
        [0, 1, 2].map(
          (axis) =>
            transform[axis]! * x +
            transform[4 + axis]! * y +
            transform[8 + axis]! * z +
            transform[12 + axis]!,
        ),
      ),
    ),
  );
  const reach = (pick: (...values: Array<number>) => number) =>
    [0, 1, 2].map((axis) => pick(...corners.map((corner) => corner[axis]!)));
  return { min: reach(Math.min), max: reach(Math.max) };
};

/**
 * The bodies of a draft's shape, each under a name that outlives a rebuild, and that Onshape's own shape of
 * the draft gives too: the earliest feature that made any of its faces, and its number among those of that
 * feature. Without a name (`part` is null) when nobody knows what made it.
 */
export function draftBodies(
  { parts, meshes }: Pick<CadModelHeader, "parts" | "meshes">,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
) {
  const rank = new Map(buildOrder.map((featureId, at) => [featureId, at]));
  const made = new Map<OnshapeFeatureId, number>();
  return parts.map(({ partId, name, mesh, transform, faceFeatureIds }) => {
    const box = boxAt(transform, meshes[mesh]!.bounds);
    const [madeBy] = faceFeatureIds
      .flat()
      .filter((featureId) => rank.has(featureId))
      .toSorted((a, b) => rank.get(a)! - rank.get(b)!);
    if (madeBy === undefined) return { partId, name, box, part: null };
    const nth = made.get(madeBy) ?? 0;
    made.set(madeBy, nth + 1);
    const part = { _tag: "draft", madeBy, nth } satisfies CadPlaceablePart;
    return { partId, name, box, part };
  });
}
export type DraftBody = ReturnType<typeof draftBodies>[number];
