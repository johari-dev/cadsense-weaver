import {
  type CadModelHeader,
  type CadPlaceablePart,
  NonNegativeInt,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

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

/** Round sides are drawn in other steps by Onshape and by this computer, so a box can differ a little. */
const SAME_SPOT = 1e-3;
/** Along X, or along the next axis when that says nothing. */
const inOrder = (a: Box, b: Box) =>
  [0, 1, 2]
    .flatMap((axis) => [a.min[axis]! - b.min[axis]!, a.max[axis]! - b.max[axis]!])
    .find((apart) => Math.abs(apart) > SAME_SPOT) ?? 0;

/**
 * The bodies of a draft's shape, each under a name that outlives a rebuild, and that Onshape's own shape of
 * the draft gives too: the earliest feature that made any of its faces, and its number among those of that
 * feature. They are numbered by where they are, because each side lists them in an order of its own. Without a name (`part` is null) when nobody knows what made it.
 */
export function draftBodies(
  { parts, meshes }: Pick<CadModelHeader, "parts" | "meshes">,
  buildOrder: ReadonlyArray<OnshapeFeatureId>,
  /** Of the draft that has these features. */
  since: number,
) {
  const rank = new Map(buildOrder.map((featureId, at) => [featureId, at]));
  const bodies = parts.map(({ partId, name, mesh, transform, faceFeatureIds }) => {
    const box = boxAt(transform, meshes[mesh]!.bounds);
    const [madeBy] = faceFeatureIds
      .flat()
      .filter((featureId) => rank.has(featureId))
      .toSorted((a, b) => rank.get(a)! - rank.get(b)!);
    return { partId, name, box, madeBy };
  });
  const alike = Map.groupBy(bodies, ({ madeBy }) => madeBy);
  const byPlace = new Map(
    [...alike].map(([madeBy, some]) => [madeBy, some.toSorted((a, b) => inOrder(a.box, b.box))]),
  );
  return bodies.map((body) => {
    const { madeBy, partId, name, box } = body;
    if (madeBy === undefined) return { partId, name, box, part: null };
    const nth = byPlace.get(madeBy)!.indexOf(body);
    const part = { _tag: "draft", madeBy, nth, since } satisfies CadPlaceablePart;
    return { partId, name, box, part };
  });
}
export type DraftBody = ReturnType<typeof draftBodies>[number];

export const NewId = Schema.Struct({
  since: NonNegativeInt,
  from: OnshapeFeatureId,
  to: OnshapeFeatureId,
});
export type NewId = typeof NewId.Type;

/**
 * A placed part as the draft names it now, null when it has no such feature. After a sync that began a new
 * history, its feature can only be one of those from Onshape, and then by the id that Onshape gave it.
 */
export function asInDraft(
  part: Extract<CadPlaceablePart, { readonly _tag: "draft" }>,
  draft: { readonly since: number; readonly fromOnshape: ReadonlySet<OnshapeFeatureId> },
  newIds: ReadonlyArray<NewId>,
) {
  const { since, fromOnshape } = draft;
  if (part.since === since) return part;
  const ids = [
    part.madeBy,
    ...newIds.flatMap(({ since, from, to }) =>
      since === part.since && from === part.madeBy ? to : [],
    ),
  ].filter((id) => fromOnshape.has(id));
  // Merged twice, it could be either.
  const [madeBy, ...others] = new Set(ids);
  return madeBy === undefined || others.length > 0 ? null : { ...part, madeBy, since };
}
