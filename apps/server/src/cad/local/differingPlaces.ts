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
/** In meters. A sheet thinner than twice this has no inside that can be told from its surface. */
const LEAST_DEPTH = 5e-5;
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
type Tree = ReturnType<typeof treeOf>;

const cornersOf = (pieces: ReadonlyArray<number>, at: number) =>
  [0, 3, 6].map((corner): Vector => [
    pieces[at + corner]!,
    pieces[at + corner + 1]!,
    pieces[at + corner + 2]!,
  ]) as unknown as readonly [Vector, Vector, Vector];

/**
 * Where one side has something that the other has not, as pieces for a tree: points of a surface, and
 * edges. Whatever differs has some of these close by: a hole has a rim, and a bulge has points on it.
 */
const cluesOf = (patches: ReadonlyArray<Patch>, points: ReadonlyArray<Vector>, size: number) =>
  treeOf([
    ...patches.flatMap(({ corners: [from, to] }) => [...from, ...to, ...to, size]),
    ...points.flatMap((at) => [...at, ...at, ...at, size]),
  ]);

/**
 * The parts of `surface` that are not on `other`, in pieces no larger than `size`. A triangle can reach
 * across a whole plate, and only a corner of it be gone, or a hole be in the middle of it.
 */
const patchesOf = (
  { pieces, owners }: Surface,
  other: Tree,
  clues: Tree,
  size: number,
  isOnshapes: boolean,
) => {
  const patches: Array<Patch> = [];
  /** The area of each face that was found, by its part. */
  const areas = new Map<Part, Map<number, number>>();
  for (const [index, { part, face }] of owners.entries()) {
    const at = index * 10;
    const slack = pieces[at + 9]!;
    const open = [cornersOf(pieces, at)];
    for (let corners = open.pop(); corners !== undefined; corners = open.pop()) {
      const [a, b, c] = corners;
      const middle: Vector = [
        (a[0] + b[0] + c[0]) / 3,
        (a[1] + b[1] + c[1]) / 3,
        (a[2] + b[2] + c[2]) / 3,
      ];
      const isThere = other.holds(middle, slack);
      if (isThere) {
        const radius = Math.max(...corners.map((corner) => lengthOf(corner, middle))) + size;
        if (!clues.find(middle, radius, () => true)) continue;
      }
      const [ab, bc, ca] = [lengthOf(a, b), lengthOf(b, c), lengthOf(c, a)];
      const longest = Math.max(ab, bc, ca);
      if (longest > size) {
        // Across its longest side, so that slivers get short and not thinner.
        const [from, to, tip] = longest === ab ? [a, b, c] : longest === bc ? [b, c, a] : [c, a, b];
        const half = middleOf(from, to);
        open.push([from, half, tip], [half, to, tip]);
        continue;
      }
      if (isThere) continue;
      patches.push({ corners, middle, part, face, isOnshapes });
      const ofPart = areas.get(part) ?? new Map<number, number>();
      areas.set(part, ofPart.set(face, (ofPart.get(face) ?? 0) + areaOf(corners)));
    }
  }
  const isWholeFace = ({ part, face }: Patch) =>
    face !== null && (areas.get(part)?.get(face) ?? 0) >= FACE_SHARE * part.faces[face]!.area;
  return { patches, isWholeFace };
};

/** What one of Onshape's parts makes of ours. */
interface ReadPart {
  readonly part: Part;
  readonly by: ReadonlyArray<ReturnType<typeof readEdges>>;
}

/** The edges that only one side has, in pieces no longer than `size`. */
const edgesOf = (ours: ReadonlyArray<Part>, theirs: ReadonlyArray<ReadPart>, size: number) => {
  const along =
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
  /** Of a longer edge, only the piece that is too long. */
  const isOff =
    (known: ReadonlyArray<Tree>) =>
    ({ corners, middle }: Patch) =>
      known.every((tree) => [...corners, middle].some((at) => !tree.holds(at, 0)));
  // Also those that ours do not follow all the way, because they do in part.
  const known = treeOf(
    theirs.flatMap(({ by }) =>
      by.flatMap(({ edges, unread }) => [
        ...edges,
        ...unread.flatMap(({ from, to }) => [...from, ...to, ...to, 0]),
      ]),
    ),
  );
  return [
    ...ours
      .flatMap((part) => part.drawn().chords.flatMap(along(part, false)))
      .filter(isOff([known])),
    ...theirs.flatMap(({ part, by }) => {
      const unread = by.map((read) => new Set(read.unread));
      return part
        .drawn()
        .chords.filter((chord) => unread.every((chords) => chords.has(chord)))
        .flatMap(along(part, true))
        .filter(isOff(by.map(({ ourEdges }) => ourEdges)));
    }),
  ];
};

/** The points of some parts that are not on the other side's surface. */
const pointsOff = (parts: ReadonlyArray<Part>, other: Tree) =>
  parts.flatMap((part) => {
    const { places } = part.drawn().surface;
    return Array.from({ length: places.length / 4 }, (_, index) => index * 4).flatMap((at) => {
      const point: Vector = [places[at]!, places[at + 1]!, places[at + 2]!];
      return other.holds(point, places[at + 3]!) ? [] : [{ point, part }];
    });
  });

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

const boxOf = (points: ReadonlyArray<Vector>): readonly [Vector, Vector] => {
  const [min, max] = [
    [Infinity, Infinity, Infinity],
    [-Infinity, -Infinity, -Infinity],
  ];
  for (const point of points)
    for (const axis of AXES) {
      min[axis] = Math.min(min[axis]!, point[axis]);
      max[axis] = Math.max(max[axis]!, point[axis]);
    }
  return [min as unknown as Vector, max as unknown as Vector];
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
const distanceTo = ({ pieces }: Surface, tree: Tree, at: Vector) => {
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
 * Where the shape built here is not Onshape's of the same features. Null when they are the same, also when
 * only the lines are others that divide the surface of a solid into faces: nobody can see those apart.
 * Only the parts that have no twin on the other side are looked at, all of them together: Onshape may
 * have made two parts where there is one here.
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
  const read = difference.theirs.map((part) => ({
    part,
    by: difference.ours.map((one) => readEdges(one, part)),
  }));
  // Where a round edge is drawn with chords, one mesh has surface that the other cannot have.
  const gaps = read.flatMap(({ by }) => by.flatMap((edges) => edges.gaps));
  const [ourTree, theirTree] = [here, there].map(({ pieces }) => treeOf(pieces.concat(gaps))) as [
    Tree,
    Tree,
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

  const edges = edgesOf(difference.ours, read, size);
  const [offHere, offThere] = [
    pointsOff(difference.ours, theirTree),
    pointsOff(difference.theirs, ourTree),
  ];
  const clues = cluesOf(
    edges,
    [...offHere, ...offThere].map(({ point }) => point),
    size,
  );
  const [onlyHere, onlyThere] = [
    patchesOf(here, theirTree, clues, size, false),
    patchesOf(there, ourTree, clues, size, true),
  ];
  const areSolid = [...difference.ours, ...difference.theirs].every(
    ({ isSolid }) => isSolid !== false,
  );
  const [ourBare, theirBare] = [treeOf(here.pieces), treeOf(there.pieces)];

  const onlyPoints = (off: typeof offHere, isOnshapes: boolean) =>
    off.map(({ point, part }): Patch => ({
      corners: [point, point, point],
      middle: point,
      part,
      face: null,
      isOnshapes,
    }));
  const surfaces = [...onlyHere.patches, ...onlyThere.patches];
  const found =
    surfaces.length + edges.length > 0
      ? [...surfaces, ...edges]
      : [...onlyPoints(offHere, false), ...onlyPoints(offThere, true)];
  const places = togetherOf(found, size).flatMap((group): ReadonlyArray<CadShapePlace> => {
    const [min, max] = boxOf(group.flatMap(({ corners }) => corners));
    const faces = new Set<string>();
    const features = new Set<OnshapeFeatureId>();
    const addFace = (part: Part, face: number, isOnshapes: boolean) => {
      if (isOnshapes) faces.add(part.faceIds[face]!);
      for (const featureId of part.faceFeatureIds[face]!) features.add(featureId);
    };
    const onSurface = group.filter(({ face }) => face !== null);
    if (onSurface.length === 0) {
      // Only a rim, such as of a hole whose wall is as low as the surfaces may be apart.
      const middle = middleOf(min, max);
      const [inHere, inThere] = [isInside(here, middle), isInside(there, middle)];
      for (const [parts, isOnshapes] of [
        [difference.ours, false],
        [difference.theirs, true],
      ] as const)
        for (const part of parts)
          for (const [face, { middle: at, size: across, area }] of part.faces.entries()) {
            const isInBox = AXES.every(
              (axis) => at[axis] >= min[axis] - size && at[axis] <= max[axis] + size,
            );
            if (area > 0 && isInBox && across <= lengthOf(min, max) * 1.05)
              addFace(part, face, isOnshapes);
          }
      const [toHere, toThere] = [
        distanceTo(here, ourBare, middle),
        distanceTo(there, theirBare, middle),
      ];
      const isHole = inHere !== inThere && Math.min(toHere, toThere) > LEAST_DEPTH;
      // Otherwise it is a line on the very same surface, which only divides it into other faces.
      if (areSolid && !isHole) return [];
      return [
        {
          min,
          max,
          off: areSolid ? (inHere ? toThere : toHere) : 0,
          material: !areSolid ? "other" : inHere ? "less" : "more",
          faceIds: [...faces],
          featureIds: [...features],
        } satisfies CadShapePlace,
      ];
    }
    const spots = some(onSurface, MAX_SPOTS);
    // Surface that only Onshape has lies in our material where it took some away, and outside where it
    // has more. Surface that only we have tells the same the other way round.
    const less = spots.filter(({ middle, isOnshapes }) =>
      isOnshapes ? isInside(here, middle) : !isInside(there, middle),
    ).length;
    for (const patch of onSurface)
      if ((patch.isOnshapes ? onlyThere : onlyHere).isWholeFace(patch))
        addFace(patch.part, patch.face!, patch.isOnshapes);
    const furthest = Math.max(
      ...some(onSurface, MAX_DISTANCES).map(({ middle, isOnshapes }) =>
        isOnshapes ? distanceTo(here, ourBare, middle) : distanceTo(there, theirBare, middle),
      ),
    );
    return [
      {
        min,
        max,
        // With no other part left, all of it is gone or new.
        off: Number.isFinite(furthest) ? furthest : lengthOf(min, max),
        material: !areSolid
          ? "other"
          : less >= 0.9 * spots.length
            ? "less"
            : less <= 0.1 * spots.length
              ? "more"
              : "other",
        faceIds: [...faces],
        featureIds: [...features],
      } satisfies CadShapePlace,
    ];
  });
  const countSolid = (parts: ReadonlyArray<Part>) =>
    parts.filter(({ isSolid }) => isSolid !== false).length;
  const areAlike = countSolid(difference.ours) === countSolid(difference.theirs);
  if (places.length === 0 && areAlike && ours.length === theirs.length) return null;
  // All that can be seen is the same, as for a solid and its skin. Then it is the parts themselves.
  const shown =
    places.length > 0
      ? places
      : difference.theirs.map((part): CadShapePlace => {
          const { pieces } = surfaceOf([part]);
          const corners = Array.from({ length: pieces.length / 10 }, (_, index) =>
            cornersOf(pieces, index * 10),
          );
          const [min, max] = boxOf(corners.flat());
          const faceIds = [...part.faceIds];
          return { min, max, off: 0, material: "other", faceIds, featureIds: [] };
        });
  const sizeOf = ({ min, max }: CadShapePlace) => lengthOf(min, max);
  return {
    how: difference.first.text,
    places: {
      _tag: "differs",
      places: shown.toSorted((one, other) => sizeOf(other) - sizeOf(one)).slice(0, MAX_PLACES),
      placeCount: shown.length,
      parts: { here: ours.length, onshape: theirs.length },
    },
  };
};
