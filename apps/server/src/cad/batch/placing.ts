import type {
  CadAssembly,
  CadHold,
  CadPieceChange,
  CadPlace,
  CadPlacedId,
  CadPlaceablePart,
  CadShapeSource,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";

import type { Box } from "../assembly/draftBodies.ts";

export type Robot = Pick<CadAssembly, "sources" | "pieces">;

/** In meters, and for the turn as well. Far below what anybody could place, far above rounding. */
const SAME_PLACE = 1e-7;
/** Onshape draws round sides in another number of steps than this computer, so boxes differ a little. */
const SAME_BOX = 1e-3;

const areClose = (one: ReadonlyArray<number>, other: ReadonlyArray<number>, by: number) =>
  one.every((value, at) => Math.abs(value - other[at]!) <= by);
const isSamePlace = (one: CadPlace | null, other: CadPlace | null) =>
  one === null || other === null ? one === other : areClose(one, other, SAME_PLACE);

export const isSameBox = (one: Box, other: Box) =>
  areClose(one.min, other.min, SAME_BOX) && areClose(one.max, other.max, SAME_BOX);

/** Which part it is. Of the document's own, whichever version, because that one changes with every write. */
const whatIs = ({ documentId, elementId, versionId, configuration }: CadShapeSource, id: string) =>
  JSON.stringify([documentId, elementId, versionId, configuration, id]);

/** Every part that is there, with what it is, by its id. What is in a group stands for the group. */
const partsOf = ({ pieces, sources }: Robot) =>
  new Map(
    pieces
      .filter(({ kind, state }) => kind === "part" && state !== "suppressed")
      .map(({ path, name, shape, transform }) => {
        const what = shape && whatIs(sources[shape.source]!, shape.partId);
        return [pieceId(path), { name, path, place: transform, what }] as const;
      }),
  );

export const countParts = (robot: Robot) => partsOf(robot).size;

/** What became of the parts of an assembly. Names and what is hidden do not count. */
export const changesBetween = (before: Robot, after: Robot): ReadonlyArray<CadPieceChange> => {
  const [old, now] = [partsOf(before), partsOf(after)];
  const isLeft = [...now].flatMap(([id, { name, place, what }]) => {
    const known = old.get(id);
    const change =
      known === undefined
        ? "added"
        : known.what !== what
          ? "replaced"
          : isSamePlace(known.place, place)
            ? null
            : "moved";
    return change === null ? [] : [{ pieceId: id, name, change } as const];
  });
  const isGone = [...old].flatMap(([id, { name }]) =>
    now.has(id) ? [] : [{ pieceId: id, name, change: "gone" } as const],
  );
  return [...isLeft, ...isGone];
};

/** One copy to put on an assembly, with the id that Onshape knows its part by. */
export interface Insert {
  readonly source: CadShapeSource;
  readonly partId: string;
  readonly place: CadPlace;
}

/** The outermost piece that is this part at this place. With an id, only that one counts. */
export const findPart = (robot: Robot, { source, partId, place }: Insert, id?: string) => {
  const wanted = whatIs(source, partId);
  return [...partsOf(robot)].find(
    ([at, piece]) =>
      piece.path.length === 1 &&
      (id === undefined || at === id) &&
      piece.what === wanted &&
      isSamePlace(piece.place, place),
  );
};

/** Whether a part at the top is still the one that a new part was to be held to. */
export const isHoldable = (robot: Robot, { to, what }: CadHold) => {
  const piece = partsOf(robot).get(to);
  const { documentId, elementId, versionId, configuration, partId } = what;
  return (
    piece?.path.length === 1 &&
    piece.what === JSON.stringify([documentId, elementId, versionId, configuration, partId])
  );
};

/** Two of them that are the same part at the same place, as the place of the second one. */
export const findTwice = (inserts: ReadonlyArray<Insert>) =>
  inserts.findIndex((one, at) =>
    inserts
      .slice(0, at)
      .some(
        (other) =>
          whatIs(one.source, one.partId) === whatIs(other.source, other.partId) &&
          isSamePlace(one.place, other.place),
      ),
  );

/** An insert whose answer never came. It may be on its branch, and by somebody's own merge in main. */
export interface UnsureInsert {
  /** All that the assembly had before, by id. */
  readonly before: ReadonlyArray<string>;
  /** What was to go in, as `whatIs` says it, and for which placed part. */
  readonly parts: ReadonlyArray<{ readonly what: string; readonly placedId: CadPlacedId }>;
}
/** Of every part at the top, also one that is switched off. */
const topIds = ({ pieces }: Robot) =>
  pieces.flatMap(({ kind, path: [id, ...inside] }) =>
    id !== undefined && inside.length === 0 && kind === "part" ? id : [],
  );
export const unsureInsert = (
  before: Robot,
  inserts: ReadonlyArray<Insert>,
  placedIds: ReadonlyArray<CadPlacedId>,
): UnsureInsert => ({
  before: topIds(before),
  parts: inserts.map(({ source, partId }, at) => ({
    what: whatIs(source, partId),
    placedId: placedIds[at]!,
  })),
});
/**
 * The placed parts that the assembly may have got that way, wherever somebody moved them since, and the pieces
 * they may be. A new piece that is switched off or cannot be read may be any of them. `isSettled` are pieces
 * that somebody knows about already.
 */
export const mayBeThere = (
  robot: Robot,
  { before, parts }: UnsureInsert,
  isSettled: ReadonlySet<string>,
) => {
  const known = new Set(before);
  const readable = partsOf(robot);
  const added = topIds(robot)
    .filter((id) => !known.has(id) && !isSettled.has(id))
    .map((id) => ({ id, what: readable.get(id)?.what ?? null }));
  return parts.flatMap(({ what, placedId }) => {
    const pieces = added.filter((one) => one.what === what || one.what === null);
    return pieces.length === 0 ? [] : [{ placedId, pieces: pieces.map(({ id }) => id) }];
  });
};

/** Onshape writes a place row by row. */
export const rowsOf = (place: CadPlace) =>
  [0, 1, 2, 3].flatMap((row) => [0, 4, 8, 12].map((column) => place[column + row]!));

interface Body {
  readonly partId: string;
  readonly box: Box;
  readonly part: CadPlaceablePart | null;
}

/**
 * Which of Onshape's bodies a part of the draft is. `drafted` are the bodies as they are here. The feature
 * that made it tells, and both sides number the bodies of one feature in an order of their own, so with
 * several only their boxes do. Says why not instead of guessing.
 */
export const findBody = (
  { madeBy, nth }: Extract<CadPlaceablePart, { readonly _tag: "draft" }>,
  drafted: ReadonlyArray<Body>,
  inOnshape: ReadonlyArray<Body>,
  /** Onshape's id for each feature that the draft added. */
  featureIds: Readonly<Record<OnshapeFeatureId, OnshapeFeatureId>>,
):
  /** `isAsDrawn` when it is as large as the one that the user has on screen, within a millimeter. */
  | { readonly partId: string; readonly isAsDrawn: boolean }
  | { readonly reason: "placed-part-gone" | "placed-part-unclear" } => {
  const madeIn = (bodies: ReadonlyArray<Body>, featureId: OnshapeFeatureId) =>
    bodies.filter(({ part }) => part?._tag === "draft" && part.madeBy === featureId);
  const unclear = { reason: "placed-part-unclear" } as const;
  const here = madeIn(drafted, madeBy);
  const there = madeIn(inOnshape, featureIds[madeBy] ?? madeBy);
  const wanted = here.find(({ part }) => part?._tag === "draft" && part.nth === nth);
  if (wanted === undefined) return unclear;
  if (there.length === 0) {
    // Onshape did not say what made each of them.
    const isUnknown = inOnshape.length === 0 || inOnshape.some(({ part }) => part === null);
    return isUnknown ? unclear : { reason: "placed-part-gone" };
  }
  if (there.length !== here.length) return unclear;
  const [only] = there;
  if (only && there.length === 1)
    return { partId: only.partId, isAsDrawn: isSameBox(only.box, wanted.box) };
  const [first, ...others] = there.filter(({ box }) => isSameBox(box, wanted.box));
  // Another one from here that fits it as well may be the one it is.
  const isShared = here.some((one) => one !== wanted && first && isSameBox(first.box, one.box));
  return first === undefined || others.length > 0 || isShared
    ? unclear
    : { partId: first.partId, isAsDrawn: true };
};
