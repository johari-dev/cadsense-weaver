import type {
  CadAssembly,
  CadPieceChange,
  CadPlace,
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

/** Onshape writes a place row by row. */
export const rowsOf = (place: CadPlace) =>
  [0, 1, 2, 3].flatMap((row) => [0, 4, 8, 12].map((column) => place[column + row]!));

interface Body {
  readonly partId: string;
  readonly box: Box;
  readonly part: CadPlaceablePart | null;
}

/**
 * Which of Onshape's bodies a part of the draft is. `drafted` are the bodies as they are here. Both sides
 * number the bodies of one feature in an order of their own, so with several only their boxes tell. Says
 * why not instead of guessing.
 */
export const findBody = (
  { madeBy, nth }: Extract<CadPlaceablePart, { readonly _tag: "draft" }>,
  drafted: ReadonlyArray<Body>,
  inOnshape: ReadonlyArray<Body>,
  /** Onshape's id for each feature that the draft added. */
  featureIds: Readonly<Record<OnshapeFeatureId, OnshapeFeatureId>>,
):
  | { readonly partId: string }
  | { readonly reason: "placed-part-gone" | "placed-part-unclear" } => {
  const madeIn = (bodies: ReadonlyArray<Body>, featureId: OnshapeFeatureId) =>
    bodies.filter(({ part }) => part?._tag === "draft" && part.madeBy === featureId);
  const unclear = { reason: "placed-part-unclear" } as const;
  if (drafted.length === 1 && inOnshape.length === 1) return inOnshape[0]!;
  const here = madeIn(drafted, madeBy);
  const there = madeIn(inOnshape, featureIds[madeBy] ?? madeBy);
  if (there.length === 0) {
    // Onshape did not say what made each of them.
    const isUnknown = inOnshape.length === 0 || inOnshape.some(({ part }) => part === null);
    return isUnknown ? unclear : { reason: "placed-part-gone" };
  }
  const wanted = here.find(({ part }) => part?._tag === "draft" && part.nth === nth);
  if (wanted === undefined || there.length !== here.length) return unclear;
  const [first, ...others] =
    there.length === 1
      ? there
      : there.filter(
          ({ box }) =>
            areClose(box.min, wanted.box.min, SAME_BOX) &&
            areClose(box.max, wanted.box.max, SAME_BOX),
        );
  return first === undefined || others.length > 0 ? unclear : first;
};
