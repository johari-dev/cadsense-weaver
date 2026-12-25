import type { CadShapeCheck, CadShapePlace, OnshapeFeatureId } from "@t3tools/contracts";

import {
  type Chord,
  compareParts,
  measureModel,
  type Part,
  readEdges,
  squaredDistance,
  treeOf,
  type Vector,
} from "./shapeDifference.ts";

/** Places closer together than this share of the parts' size count as one, */
const NEAR_SHARE = 1 / 200;
/** or than half a millimeter. */
const NEAR_METERS = 5e-4;
/** A face is one of the places, and not only touched by one, when this much of it is. */
const FACE_SHARE = 0.5;
/** Nobody looks at more. */
const MAX_PLACES = 50;
/** So many spots of a place tell whether there is less or more, */
const MAX_SPOTS = 40;
/** and so many how far off it is. */
const MAX_DISTANCES = 400;
/** Not along any edge that a person would draw, so that it hardly ever meets one. */
const RAY: Vector = [0.4361, 0.2917, 0.8513];

export type Differs = Extract<CadShapeCheck, { readonly _tag: "differs" }>;

const AXES = [0, 1, 2] as const;
const middleOf = (one: Vector, other: Vector): Vector => [
  (one[0] + other[0]) / 2,
  (one[1] + other[1]) / 2,
  (one[2] + other[2]) / 2,
];
const lengthOf = (one: Vector, other: Vector) =>
  Math.hypot(one[0] - other[0], one[1] - other[1], one[2] - other[2]);

/** A small triangle of one surface that the other does not have. */
interface Patch {
  readonly corners: readonly [Vector, Vector, Vector];
  readonly middle: Vector;
  readonly part: Part;
  /** Null for a piece of an edge. */
  readonly face: number | null;
  readonly isOnshapes: boolean;
}

/** The surfaces of some parts, one after another. */
const surfaceOf = (parts: ReadonlyArray<Part>) => {
  const drawn = parts.map((part) => ({ part, ...part.drawn().surface }));
  return {
    pieces: drawn.flatMap(({ pieces }) => pieces),
    owners: drawn.flatMap(({ part, faceOf }) => faceOf.map((face) => ({ part, face }))),
  };
};
type Surface = ReturnType<typeof surfaceOf>;

const cornersOf = (pieces: ReadonlyArray<number>, at: number) =>
  [0, 3, 6].map((corner): Vector => [
    pieces[at + corner]!,
    pieces[at + corner + 1]!,
    pieces[at + corner + 2]!,
  ]) as unknown as readonly [Vector, Vector, Vector];

/**
 * The parts of `surface` that are not on `other`, in pieces no larger than `size`. A triangle can reach
 * across a whole plate, and only a corner of it be gone.
 */
const patchesOf = (
  { pieces, owners }: Surface,
  other: ReturnType<typeof treeOf>,
  size: number,
  isOnshapes: boolean,
) => {
  const patches: Array<Patch> = [];
  /** The area of each face that was found, by its part. */
  const areas = new Map<Part, Map<number, number>>();
  for (const [index, { part, face }] of owners.entries()) {
    const at = index * 10;
    const slack = pieces[at + 9]!;
    const whole = cornersOf(pieces, at);
    const centerOf = ([a, b, c]: typeof whole): Vector => [
      (a[0] + b[0] + c[0]) / 3,
      (a[1] + b[1] + c[1]) / 3,
      (a[2] + b[2] + c[2]) / 3,
    ];
    // Never by its corners alone: a hole can be in the middle of one.
    const open = [whole];
    for (let corners = open.pop(); corners !== undefined; corners = open.pop()) {
      const [a, b, c] = corners;
      const [ab, bc, ca] = [lengthOf(a, b), lengthOf(b, c), lengthOf(c, a)];
      const longest = Math.max(ab, bc, ca);
      if (longest > size) {
        // Across its longest side, so that slivers get short and not thinner.
        const [from, to, tip] = longest === ab ? [a, b, c] : longest === bc ? [b, c, a] : [c, a, b];
        const half = middleOf(from, to);
        open.push([from, half, tip], [half, to, tip]);
        continue;
      }
      const middle = centerOf(corners);
      if (other.holds(middle, slack)) continue;
      patches.push({ corners, middle, part, face, isOnshapes });
      const ofPart = areas.get(part) ?? new Map<number, number>();
      areas.set(part, ofPart.set(face, (ofPart.get(face) ?? 0) + areaOf(corners)));
    }
  }
  const isWholeFace = ({ part, face }: Patch) =>
    face !== null && (areas.get(part)?.get(face) ?? 0) >= FACE_SHARE * part.faces[face]!.area;
  return { patches, isWholeFace };
};

/**
 * The edges that only one side has, for shapes with the same surface: one of them is split along other
 * lines. Of all, if even those agree, as for a solid and its skin.
 */
const edgesOf = (ours: ReadonlyArray<Part>, theirs: ReadonlyArray<Part>, size: number) => {
  /** In pieces no longer than `size`. */
  const patchesAlong =
    (part: Part, isOnshapes: boolean) =>
    ({ from, to }: Chord): ReadonlyArray<Patch> => {
      const count = Math.max(1, Math.ceil(lengthOf(from, to) / size));
      const at = (index: number) =>
        from.map(
          (value, axis) => value + (index / count) * (to[axis]! - value),
        ) as unknown as Vector;
      return Array.from({ length: count }, (_, index) => {
        const [start, end] = [at(index), at(index + 1)];
        const middle = middleOf(start, end);
        return { corners: [start, end, end], middle, part, face: null, isOnshapes };
      });
    };
  const read = theirs.map((part) => ({ part, by: ours.map((one) => readEdges(one, part)) }));
  const known = treeOf(read.flatMap(({ by }) => by.flatMap(({ edges }) => edges)));
  const all = {
    ours: ours.flatMap((part) => part.drawn().chords.flatMap(patchesAlong(part, false))),
    theirs: theirs.flatMap((part) => part.drawn().chords.flatMap(patchesAlong(part, true))),
  };
  const only = [
    ...all.ours.filter(({ corners, middle }) =>
      [...corners, middle].some((at) => !known.holds(at, 0)),
    ),
    ...read.flatMap(({ part, by }) =>
      part
        .drawn()
        .chords.filter((chord) => by.every(({ unread }) => unread.includes(chord)))
        .flatMap(patchesAlong(part, true)),
    ),
  ];
  return only.length > 0 ? only : [...all.ours, ...all.theirs];
};

const areaOf = ([a, b, c]: Patch["corners"]) => {
  const [u, v] = [AXES.map((axis) => b[axis] - a[axis]), AXES.map((axis) => c[axis] - a[axis])];
  return (
    Math.hypot(
      u[1]! * v[2]! - u[2]! * v[1]!,
      u[2]! * v[0]! - u[0]! * v[2]!,
      u[0]! * v[1]! - u[1]! * v[0]!,
    ) / 2
  );
};

/** Those that touch, or nearly. Space is cut into cells of `size`, and neighbors belong together. */
const togetherOf = (patches: ReadonlyArray<Patch>, size: number) => {
  const cells = new Map<string, { readonly cell: Vector; readonly patches: Set<Patch> }>();
  const keyOf = (cell: Vector) => cell.join();
  for (const patch of patches)
    for (const point of [...patch.corners, patch.middle]) {
      const cell = point.map((value) => Math.floor(value / size)) as unknown as Vector;
      const known = cells.get(keyOf(cell));
      if (known) known.patches.add(patch);
      else cells.set(keyOf(cell), { cell, patches: new Set([patch]) });
    }
  const groups: Array<ReadonlyArray<Patch>> = [];
  for (const [key, first] of cells) {
    if (!cells.delete(key)) continue;
    const group = new Set<Patch>();
    const open = [first];
    for (let one = open.pop(); one !== undefined; one = open.pop()) {
      for (const patch of one.patches) group.add(patch);
      const [x, y, z] = one.cell;
      for (let near = 0; near < 27; near += 1) {
        const next = keyOf([
          x + (near % 3) - 1,
          y + (Math.floor(near / 3) % 3) - 1,
          z + Math.floor(near / 9) - 1,
        ]);
        const found = cells.get(next);
        if (found === undefined) continue;
        cells.delete(next);
        open.push(found);
      }
    }
    groups.push([...group]);
  }
  return groups;
};

/** How far a point is from a surface. */
const distanceTo = ({ pieces }: Surface, tree: ReturnType<typeof treeOf>, at: Vector) => {
  if (pieces.length === 0) return Infinity;
  for (let radius = 1e-3; ; radius *= 4) {
    let nearest = Infinity;
    tree.find(at, radius, (piece) => {
      nearest = Math.min(nearest, squaredDistance(pieces, piece * 10, at[0], at[1], at[2]));
      return false;
    });
    if (Math.sqrt(nearest) <= radius) return Math.sqrt(nearest);
  }
};

/** Whether a point is inside of the solids with this surface, by how often a ray from it leaves them. */
const isInside = ({ pieces }: Surface, [x, y, z]: Vector) => {
  let crossings = 0;
  for (let at = 0; at < pieces.length; at += 10) {
    const [ax, ay, az] = [pieces[at]! - x, pieces[at + 1]! - y, pieces[at + 2]! - z];
    const [ux, uy, uz] = [
      pieces[at + 3]! - x - ax,
      pieces[at + 4]! - y - ay,
      pieces[at + 5]! - z - az,
    ];
    const [vx, vy, vz] = [
      pieces[at + 6]! - x - ax,
      pieces[at + 7]! - y - ay,
      pieces[at + 8]! - z - az,
    ];
    const [px, py, pz] = [
      RAY[1] * vz - RAY[2] * vy,
      RAY[2] * vx - RAY[0] * vz,
      RAY[0] * vy - RAY[1] * vx,
    ];
    const size = ux * px + uy * py + uz * pz;
    if (size === 0) continue;
    const s = -(ax * px + ay * py + az * pz) / size;
    if (s < 0 || s > 1) continue;
    const [qx, qy, qz] = [uy * az - uz * ay, uz * ax - ux * az, ux * ay - uy * ax];
    const t = (RAY[0] * qx + RAY[1] * qy + RAY[2] * qz) / size;
    if (t < 0 || s + t > 1) continue;
    if ((vx * qx + vy * qy + vz * qz) / size > 0) crossings += 1;
  }
  return crossings % 2 === 1;
};

/** Some of a list, spread evenly over it. */
const some = <A>(list: ReadonlyArray<A>, most: number) => {
  const step = Math.ceil(list.length / most) || 1;
  return list.filter((_, index) => index % step === 0);
};

/**
 * Where the shape built here is not Onshape's of the same features, or null when they are the same. Only
 * the parts that have no twin on the other side are looked at, all of them together: Onshape may have
 * made two parts where there is one here.
 */
export const differingPlaces = (
  local: Uint8Array | null,
  onshape: Uint8Array | null,
): { readonly how: string; readonly places: Differs } | null => {
  const ours = local === null ? [] : measureModel(local, true);
  const theirs = onshape === null ? [] : measureModel(onshape, false);
  const difference = compareParts(ours, theirs);
  if (difference === null) return null;

  const [here, there] = [surfaceOf(difference.ours), surfaceOf(difference.theirs)];
  // Where a round edge is drawn with chords, one mesh has surface that the other cannot have.
  const gaps = difference.ours.flatMap((one) =>
    difference.theirs.flatMap((other) => readEdges(one, other).gaps),
  );
  const [ourTree, theirTree] = [here, there].map(({ pieces }) => treeOf(pieces.concat(gaps))) as [
    ReturnType<typeof treeOf>,
    ReturnType<typeof treeOf>,
  ];
  const all = [...here.pieces, ...there.pieces];
  const reach = AXES.map((axis) => {
    let [low, high] = [Infinity, -Infinity];
    for (let at = axis; at < all.length; at += 10)
      for (const value of [all[at]!, all[at + 3]!, all[at + 6]!]) {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    return Math.max(0, high - low);
  });
  const size = Math.max(NEAR_METERS, Math.hypot(...reach) * NEAR_SHARE);

  const [onlyHere, onlyThere] = [
    patchesOf(here, theirTree, size, false),
    patchesOf(there, ourTree, size, true),
  ];
  const areSolid = [...difference.ours, ...difference.theirs].every(
    ({ isSolid }) => isSolid !== false,
  );
  const [ourBare, theirBare] = [treeOf(here.pieces), treeOf(there.pieces)];

  const surfaces = [...onlyHere.patches, ...onlyThere.patches];
  const found = surfaces.length > 0 ? surfaces : edgesOf(difference.ours, difference.theirs, size);
  const places = togetherOf(found, size).map((group) => {
    const spots = some(group, MAX_SPOTS);
    // Surface that only Onshape has lies in our material where it took some away, and outside where it
    // has more. Surface that only we have tells the same the other way round.
    const less = spots.filter(({ middle, isOnshapes }) =>
      isOnshapes ? isInside(here, middle) : !isInside(there, middle),
    ).length;
    const faces = new Set<string>();
    const features = new Set<OnshapeFeatureId>();
    for (const patch of group) {
      const { part, face, isOnshapes } = patch;
      if (face === null || !(isOnshapes ? onlyThere : onlyHere).isWholeFace(patch)) continue;
      if (isOnshapes) faces.add(part.faceIds[face]!);
      for (const featureId of part.faceFeatureIds[face]!) features.add(featureId);
    }
    const box = (pick: typeof Math.min) =>
      AXES.map((axis) =>
        group.reduce(
          (known, { corners }) => pick(known, ...corners.map((corner) => corner[axis])),
          group[0]!.middle[axis],
        ),
      ) as unknown as Vector;
    const distances = some(group, MAX_DISTANCES).map(({ middle, isOnshapes }) =>
      isOnshapes ? distanceTo(here, ourBare, middle) : distanceTo(there, theirBare, middle),
    );
    const [min, max] = [box(Math.min), box(Math.max)];
    const furthest = Math.max(...distances);
    return {
      min,
      max,
      // With no other part left, all of it is gone or new.
      off: Number.isFinite(furthest) ? furthest : lengthOf(min, max),
      material:
        !areSolid || surfaces.length === 0
          ? "other"
          : less >= 0.9 * spots.length
            ? "less"
            : less <= 0.1 * spots.length
              ? "more"
              : "other",
      faceIds: [...faces],
      featureIds: [...features],
    } satisfies CadShapePlace;
  });
  const sizeOf = ({ min, max }: CadShapePlace) => lengthOf(min, max);
  return {
    how: difference.first.text,
    places: {
      _tag: "differs",
      places: places.toSorted((one, other) => sizeOf(other) - sizeOf(one)).slice(0, MAX_PLACES),
      placeCount: places.length,
      parts: { here: ours.length, onshape: theirs.length },
    },
  };
};
