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

const middleOf = ({ min, max }: Box, axis: number) => (min[axis]! + max[axis]!) / 2;
/** In meters. Up to here two middles count as the same, and from there on as apart. */
const [SAME, APART] = [0.5e-3, 1.5e-3];
/**
 * In the order of their middles along X, then Y, then Z, which is the same for each way to draw them: round
 * sides come out a little different. Null when that is not certain, so no two sides ever number them differently.
 */
const inOrder = <Body extends { readonly box: Box }>(
  bodies: ReadonlyArray<Body>,
  axis = 0,
): ReadonlyArray<Body> | null => {
  if (bodies.length < 2) return bodies;
  if (axis === 3) return null;
  const groups: Array<Array<Body>> = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const body of bodies.toSorted((a, b) => middleOf(a.box, axis) - middleOf(b.box, axis))) {
    const middle = middleOf(body.box, axis);
    const gap = middle - last;
    if (gap > SAME && gap < APART) return null;
    if (gap >= APART) groups.push([]);
    groups.at(-1)!.push(body);
    last = middle;
  }
  const ordered = groups.map((group) => inOrder(group, axis + 1));
  return ordered.some((group) => group === null) ? null : ordered.flatMap((group) => group ?? []);
};

/**
 * The bodies of a draft's shape, each under a name that outlives a rebuild, and that Onshape's own shape of
 * the draft gives too: the earliest feature that made any of its faces, and its number among those of that
 * feature. They are numbered by where they are, because each side lists them in an order of its own. Without a name (`part` is null) when nobody knows what made it, or which of
 * them it is.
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
  const byPlace = new Map([...alike].map(([madeBy, some]) => [madeBy, inOrder(some)]));
  return bodies.map((body) => {
    const { madeBy, partId, name, box } = body;
    const nth = byPlace.get(madeBy)?.indexOf(body);
    if (madeBy === undefined || nth === undefined) return { partId, name, box, part: null };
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
