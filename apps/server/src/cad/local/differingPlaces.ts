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
/** They are measured in ever smaller pieces, as long as those are larger than this, in meters, */
const FINEST_METERS = 2.5e-4;
/** and as there are fewer than this. */
const MANY_PATCHES = 10_000;
/** A face is one of the places, and not only touched by one, when this much of it is. */
const FACE_SHARE = 0.5;
/** Nobody looks at more. */
const MAX_PLACES = 50;
/** For how far off a place is, so many spots of it are enough, */
const MAX_SPOTS = 400;
/** and so many that can tell are asked whether there is less or more. */
const MAX_SIDES = 40;
/** Without any surface, so many lines are tried across a place each way, and so many points on each of them. */
const PROBES = 7;
/** How far around an edge its own faces are looked for, in meters. Two meshes of it are as close. */
const BESIDE_METERS = 5e-5;
/**
 * The cosine of 30 degrees. Two faces that meet at less pass into each other, or are one that a line divides:
 * Onshape draws a round face with a corner every 15.
 */
const CREASE = Math.cos(Math.PI / 6);
/** Boxes of the same part are as close as this, in meters. */
const SAME_BOX_METERS = 5e-4;
/** Not along any edge that a person would draw, so that it hardly ever meets one. */
const RAY: Vector = [0.4361, 0.2917, 0.8513];

export type Differs = Extract<CadShapeCheck, { readonly _tag: "differs" }>;
type Tree = ReturnType<typeof treeOf>;

const AXES = [0, 1, 2] as const;
const middleOf = (one: Vector, other: Vector): Vector => [
  (one[0] + other[0]) / 2,
  (one[1] + other[1]) / 2,
  (one[2] + other[2]) / 2,
];
const lengthOf = (one: Vector, other: Vector) =>
  Math.hypot(one[0] - other[0], one[1] - other[1], one[2] - other[2]);
/** Square to a triangle, and twice as long as it is large. */
const squareTo = ([a, b, c]: Patch["corners"]): Vector => {
  const [ux, uy, uz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const [vx, vy, vz] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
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

/** A small piece of a surface or an edge that the other side does not have. An edge has its end twice. */
interface Patch {
  readonly corners: readonly [Vector, Vector, Vector];
  readonly middle: Vector;
  readonly part: Part;
  readonly isOnshapes: boolean;
  /** The face it is on, or those beside an edge. */
  readonly faces: ReadonlyArray<number>;
  readonly isEdge: boolean;
}

const cornersOf = (pieces: ReadonlyArray<number>, at: number) =>
  [0, 3, 6].map((corner): Vector => [
    pieces[at + corner]!,
    pieces[at + corner + 1]!,
    pieces[at + corner + 2]!,
  ]) as unknown as readonly [Vector, Vector, Vector];

/** The surfaces of some parts together, and a tree of them. */
const sideOf = (parts: ReadonlyArray<Part>, isOnshapes: boolean) => {
  const drawn = parts.map((part) => ({ part, ...part.drawn().surface }));
  const pieces = drawn.flatMap((surface) => surface.pieces);
  return {
    parts,
    isOnshapes,
    pieces,
    owners: drawn.flatMap(({ part, faceOf }) => faceOf.map((face) => ({ part, face }))),
    tree: treeOf(pieces),
  };
};
type Side = ReturnType<typeof sideOf>;

/** Whether two faces of the same side meet at an angle there, and not only a line divides one. */
const isCrease = ({ pieces, tree }: Side, [x, y, z]: Vector) => {
  const directions: Array<Vector> = [];
  tree.find([x, y, z], BESIDE_METERS, (piece) => {
    if (squaredDistance(pieces, piece * 10, x, y, z) > BESIDE_METERS ** 2) return false;
    const square = squareTo(cornersOf(pieces, piece * 10));
    const length = Math.hypot(...square);
    if (length > 0) directions.push(square.map((value) => value / length) as unknown as Vector);
    return false;
  });
  const [first, ...others] = directions;
  return others.some(
    (one) =>
      first !== undefined && one[0] * first[0] + one[1] * first[1] + one[2] * first[2] < CREASE,
  );
};

/** One of Onshape's parts, as each of ours makes sense of its edges. */
interface ReadPart {
  readonly part: Part;
  readonly by: ReadonlyArray<ReturnType<typeof readEdges>>;
}

/**
 * The edges that only one side has, in pieces no longer than `size`. Lines that only divide a side of a solid
 * into more faces are left out: nobody can see those apart. A sheet's own outline looks the same.
 */
const edgesOf = (
  ours: Side,
  theirs: Side,
  read: ReadonlyArray<ReadPart>,
  size: number,
  areSolid: boolean,
) => {
  const along =
    (part: Part, isOnshapes: boolean, pieceSize = size) =>
    ({ from, to, faces }: Pick<Chord, "from" | "to" | "faces">): ReadonlyArray<Patch> => {
      const count = Math.max(1, Math.ceil(lengthOf(from, to) / pieceSize));
      const at = (index: number) =>
        from.map(
          (value, axis) => value + (index / count) * (to[axis]! - value),
        ) as unknown as Vector;
      return Array.from({ length: count }, (_, index) => {
        const [start, end] = [at(index), at(index + 1)];
        const corners = [start, end, end] as const;
        return { corners, middle: middleOf(start, end), part, isOnshapes, faces, isEdge: true };
      });
    };
  /** Of a longer edge, only the piece that is too long. */
  const isOff =
    (known: ReadonlyArray<Tree>) =>
    ({ corners, middle }: Patch) =>
      known.every((tree) => [...corners, middle].some((at) => !tree.holds(at, 0)));
  // Also those that ours do not follow all the way, because they do in part.
  const known = treeOf(
    read.flatMap(({ by }) =>
      by.flatMap(({ edges, unread }) => [
        ...edges,
        ...unread.flatMap(({ from, to }) => [...from, ...to, ...to, 0]),
      ]),
    ),
  );
  const isOursOff = isOff([known]);
  const areTheirsOff = new Map(
    read.map(({ part, by }) => [part, isOff(by.map(({ ourEdges }) => ourEdges))]),
  );
  const isMeant = (patch: Patch) =>
    (patch.isOnshapes ? areTheirsOff.get(patch.part)! : isOursOff)(patch) &&
    (!areSolid || isCrease(patch.isOnshapes ? theirs : ours, patch.middle));
  const edges = [
    ...ours.parts.flatMap((part) => part.drawn().chords.flatMap(along(part, false))),
    ...read.flatMap(({ part, by }) => {
      const unread = by.map((one) => new Set(one.unread));
      return part
        .drawn()
        .chords.filter((chord) => unread.every((chords) => chords.has(chord)))
        .flatMap(along(part, true));
    }),
  ].filter(isMeant);
  return {
    edges,
    /** The same in smaller pieces, without those that both sides have after all. */
    cutTo: (pieceSize: number) =>
      edges
        .flatMap(({ part, isOnshapes, faces, corners: [from, to] }) =>
          along(part, isOnshapes, pieceSize)({ from, to, faces }),
        )
        .filter(isMeant),
  };
};

/** The points of one side that are not on the other's surface. */
const pointsOff = ({ parts, isOnshapes }: Side, other: Tree) =>
  parts.flatMap((part) => {
    const { places } = part.drawn().surface;
    return Array.from({ length: places.length / 4 }, (_, index) => index * 4).flatMap(
      (at): ReadonlyArray<Patch> => {
        const middle: Vector = [places[at]!, places[at + 1]!, places[at + 2]!];
        if (other.holds(middle, places[at + 3]!)) return [];
        const corners = [middle, middle, middle] as const;
        return [{ corners, middle, part, isOnshapes, faces: [], isEdge: false }];
      },
    );
  });

/**
 * The parts of a side that are not on `other`, in pieces no larger than `size`, and which triangles they are
 * of. A triangle can reach across a whole plate, and only a corner of it be gone, or a hole be in the
 * middle of it. Then one of the `clues` is near: a hole has a rim, and a bulge has points on it.
 */
const patchesOf = (
  { pieces, owners, isOnshapes }: Side,
  other: Tree,
  clues: Tree,
  size: number,
  triangles: ReadonlyArray<number>,
) => {
  const patches: Array<Patch> = [];
  const touched: Array<number> = [];
  for (const index of triangles) {
    const { part, face } = owners[index]!;
    const at = index * 10;
    const slack = pieces[at + 9]!;
    const before = patches.length;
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
        const radius = Math.max(...corners.map((corner) => lengthOf(corner, middle)));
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
      if (!isThere)
        patches.push({ corners, middle, part, isOnshapes, faces: [face], isEdge: false });
    }
    if (patches.length > before) touched.push(index);
  }
  return { patches, touched };
};

/** Those that touch, or are at most about twice `size` apart: space is cut into cells, and neighbors belong together. */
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

/** How far a point is from a side's surface. */
const distanceTo = ({ pieces, tree }: Side, at: Vector) => {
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

/** Where a line through a point goes through the surface of each part of a side, as distances along `RAY`. */
const crossingsOf = ({ pieces, owners }: Side, [x, y, z]: Vector) => {
  const crossings = new Map<Part, Array<number>>();
  const [rx, ry, rz] = RAY;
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
    const [px, py, pz] = [ry * vz - rz * vy, rz * vx - rx * vz, rx * vy - ry * vx];
    const size = ux * px + uy * py + uz * pz;
    if (size === 0) continue;
    const s = -(ax * px + ay * py + az * pz) / size;
    if (s < 0 || s > 1) continue;
    const [qx, qy, qz] = [uy * az - uz * ay, uz * ax - ux * az, ux * ay - uy * ax];
    const t = (rx * qx + ry * qy + rz * qz) / size;
    if (t < 0 || s + t > 1) continue;
    const { part } = owners[at / 10]!;
    const ofPart = crossings.get(part) ?? [];
    crossings.set(part, ofPart);
    ofPart.push((vx * qx + vy * qy + vz * qz) / size);
  }
  return [...crossings.values()];
};
/** Whether a point of that line is inside of any part, by how often the rest of the line leaves it. */
const isInside = (crossings: ReturnType<typeof crossingsOf>, along: number) =>
  crossings.some((ofPart) => ofPart.filter((crossing) => crossing > along).length % 2 === 1);

/** Some of a list, spread evenly over it. */
const some = <A>(list: ReadonlyArray<A>, most: number) => {
  const step = Math.ceil(list.length / most) || 1;
  return list.filter((_, index) => index % step === 0);
};
/** How far the farthest of these is from the other side: of some of them, and then of those around that one. */
const farthestOf = (patches: ReadonlyArray<Patch>, across: number, ours: Side, theirs: Side) => {
  const measure = (list: ReadonlyArray<Patch>) =>
    some(list, MAX_SPOTS).reduce(
      (known, patch) => {
        const off = distanceTo(patch.isOnshapes ? ours : theirs, patch.middle);
        return off > known.off ? { off, patch } : known;
      },
      { off: -1, patch: patches[0]! },
    );
  const first = measure(patches);
  const around = patches.filter(
    ({ middle }) => lengthOf(middle, first.patch.middle) <= across / 10,
  );
  return Math.max(first.off, measure(around).off);
};

/**
 * Whether Onshape has less or more at a place: by what is close before and behind each of its pieces of surface.
 * Where two parts touch or are in each other, there is material on both sides, here as there. Such a piece
 * cannot tell, so others are asked, a few from everywhere at a time.
 */
const materialAt = (patches: ReadonlyArray<Patch>, ours: Side, theirs: Side) => {
  let [less, more] = [0, 0];
  const spots = some(patches, MAX_SPOTS);
  const rounds = Math.ceil(spots.length / MAX_SIDES);
  const inTurn = Array.from({ length: rounds }, (_, round) =>
    spots.filter((_spot, index) => index % rounds === round),
  ).flat();
  for (const { middle } of inTurn) {
    if (less + more >= MAX_SIDES) break;
    const [inOurs, inTheirs] = [crossingsOf(ours, middle), crossingsOf(theirs, middle)];
    for (const along of [-BESIDE_METERS / 2, BESIDE_METERS / 2]) {
      const isOurs = isInside(inOurs, along);
      if (isOurs === isInside(inTheirs, along)) continue;
      if (isOurs) less += 1;
      else more += 1;
    }
  }
  return materialOf(less, more);
};
const materialOf = (less: number, more: number): CadShapePlace["material"] => {
  const all = less + more;
  return all === 0 ? "other" : less >= 0.9 * all ? "less" : more >= 0.9 * all ? "more" : "other";
};

/**
 * The same for a place with nothing but edges, and how deep it is at most. By lines through the middle of the
 * box, each with some points on it: whether those are inside costs one look at the surface for each line.
 */
const materialIn = (min: Vector, max: Vector, ours: Side, theirs: Side) => {
  let [less, more, deepest] = [0, 0, 0];
  const share = (step: number) => (step + 0.5) / PROBES;
  for (let line = 0; line < PROBES ** 2; line += 1) {
    const middle: Vector = [
      min[0] + share(line % PROBES) * (max[0] - min[0]),
      min[1] + share(Math.floor(line / PROBES)) * (max[1] - min[1]),
      (min[2] + max[2]) / 2,
    ];
    // From where to where the line is in the box.
    const [enters, leaves] = AXES.reduce(
      ([from, to], axis) => {
        const reach = (max[axis] - min[axis]) / 2 / RAY[axis];
        const at = ((min[axis] + max[axis]) / 2 - middle[axis]) / RAY[axis];
        return [Math.max(from, at - reach), Math.min(to, at + reach)] as const;
      },
      [-Infinity, Infinity] as const,
    );
    if (enters >= leaves) continue;
    const [inOurs, inTheirs] = [crossingsOf(ours, middle), crossingsOf(theirs, middle)];
    for (let step = 0; step < PROBES; step += 1) {
      const along = enters + share(step) * (leaves - enters);
      const isOurs = isInside(inOurs, along);
      if (isOurs === isInside(inTheirs, along)) continue;
      if (isOurs) less += 1;
      else more += 1;
      const at = middle.map((value, axis) => value + along * RAY[axis]!) as unknown as Vector;
      const gone = distanceTo(isOurs ? theirs : ours, at);
      deepest = Math.max(deepest, Number.isFinite(gone) ? gone : lengthOf(min, max) / 2);
    }
  }
  return { material: materialOf(less, more), deepest };
};

/** The parts of `some` for which `others` have none of the same kind in the same box. */
const ofOtherKind = (parts: ReadonlyArray<Part>, others: ReadonlyArray<Part>) => {
  const boxed = (list: ReadonlyArray<Part>) =>
    list.map((part) => {
      const { pieces } = part.drawn().surface;
      const count = pieces.length / 10;
      const corners = Array.from({ length: count }, (_, index) => cornersOf(pieces, index * 10));
      return { part, box: boxOf(corners.flat()) };
    });
  const free = new Set(boxed(others));
  return boxed(parts).flatMap(({ part, box: [min, max] }) => {
    const inSameBox = [...free].filter(
      ({ box }) =>
        lengthOf(box[0], min) <= SAME_BOX_METERS && lengthOf(box[1], max) <= SAME_BOX_METERS,
    );
    // Then it is another shape, which is found by its surface.
    if (inSameBox.length === 0) return [];
    const twin = inSameBox.find(
      (one) => (one.part.isSolid ?? part.isSolid) === (part.isSolid ?? one.part.isSolid),
    );
    if (twin === undefined) return [{ part, min, max }];
    free.delete(twin);
    return [];
  });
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
  const here = local === null ? [] : measureModel(local, true);
  const there = onshape === null ? [] : measureModel(onshape, false);
  const difference = compareParts(here, there);
  if (difference === null) return null;

  const [ours, theirs] = [sideOf(difference.ours, false), sideOf(difference.theirs, true)];
  const read = difference.theirs.map((part) => ({
    part,
    by: difference.ours.map((one) => readEdges(one, part)),
  }));
  // Where a round edge is drawn with chords, one mesh has surface that the other cannot have.
  const gaps = read.flatMap(({ by }) => by.flatMap((edges) => edges.gaps));
  const [ourTree, theirTree] = [ours, theirs].map(({ pieces, tree }) =>
    gaps.length === 0 ? tree : treeOf(pieces.concat(gaps)),
  ) as [Tree, Tree];
  const [low, high] = boxOf(
    [...ours.pieces.keys()]
      .filter((at) => at % 10 === 0)
      .flatMap((at) => cornersOf(ours.pieces, at))
      .concat(
        [...theirs.pieces.keys()]
          .filter((at) => at % 10 === 0)
          .flatMap((at) => cornersOf(theirs.pieces, at)),
      ),
  );
  const size = Math.max(NEAR_METERS, lengthOf(low, high) * NEAR_SHARE);

  const areSolid = [...difference.ours, ...difference.theirs].every(
    ({ isSolid }) => isSolid !== false,
  );
  const { edges, cutTo: cutEdgesTo } = edgesOf(ours, theirs, read, size, areSolid);
  const points = [...pointsOff(ours, theirTree), ...pointsOff(theirs, ourTree)];
  const cutTo = (
    pieceSize: number,
    from: readonly [ReadonlyArray<number>, ReadonlyArray<number>],
  ): { readonly patches: ReadonlyArray<Patch>; readonly pieceSize: number } => {
    const clues = treeOf(
      [...edges, ...points].flatMap(({ corners: [start, end] }) => [
        ...start,
        ...end,
        ...end,
        pieceSize,
      ]),
    );
    const [onlyHere, onlyThere] = [
      patchesOf(ours, theirTree, clues, pieceSize, from[0]),
      patchesOf(theirs, ourTree, clues, pieceSize, from[1]),
    ];
    const patches = [...onlyHere.patches, ...onlyThere.patches];
    const isExact = pieceSize <= FINEST_METERS || patches.length > MANY_PATCHES;
    // Without any, the first look may have been too coarse for something small, but only near an edge.
    if (isExact || (patches.length === 0 && edges.length === 0)) return { patches, pieceSize };
    return cutTo(pieceSize / 4, edges.length === 0 ? [onlyHere.touched, onlyThere.touched] : from);
  };
  const { patches, pieceSize } = cutTo(size, [[...ours.owners.keys()], [...theirs.owners.keys()]]);

  /** The area of each face that was found, by its part. */
  const areas = new Map<Part, Map<number, number>>();
  for (const { part, faces, corners } of patches) {
    const ofPart = areas.get(part) ?? new Map<number, number>();
    const area = Math.hypot(...squareTo(corners)) / 2;
    areas.set(part, ofPart.set(faces[0]!, (ofPart.get(faces[0]!) ?? 0) + area));
  }
  /** The box around each face of a part. */
  const boxes = new Map<Part, ReadonlyArray<readonly [Vector, Vector]>>();
  const boxesOf = (part: Part) => {
    const known = boxes.get(part);
    if (known) return known;
    const corners = part.faces.map((): Array<Vector> => []);
    const { pieces, faceOf } = part.drawn().surface;
    for (const [index, face] of faceOf.entries())
      corners[face]!.push(...cornersOf(pieces, index * 10));
    const all = corners.map(boxOf);
    boxes.set(part, all);
    return all;
  };
  const isWholeFace = (part: Part, face: number) =>
    (areas.get(part)?.get(face) ?? 0) >= FACE_SHARE * part.faces[face]!.area;

  const found = patches.length + edges.length > 0 ? [...patches, ...cutEdgesTo(pieceSize)] : points;
  const groups = togetherOf(found, size)
    .map((group) => {
      const [min, max] = boxOf(group.flatMap(({ corners }) => corners));
      return { group, min, max, across: lengthOf(min, max) };
    })
    .toSorted((one, other) => other.across - one.across);
  const places = groups.slice(0, MAX_PLACES).map(({ group, min, max, across }): CadShapePlace => {
    const facesOf = (isMeant: (patch: Patch, face: number) => boolean) => {
      const [faceIds, featureIds] = [new Set<string>(), new Set<OnshapeFeatureId>()];
      for (const patch of group)
        for (const face of patch.faces) {
          if (!isMeant(patch, face)) continue;
          const { part, isOnshapes } = patch;
          if (isOnshapes) faceIds.add(part.faceIds[face]!);
          for (const featureId of part.faceFeatureIds[face]!) featureIds.add(featureId);
        }
      return { faceIds: [...faceIds], featureIds: [...featureIds] };
    };
    const isWithin = ([low, high]: readonly [Vector, Vector]) =>
      AXES.every(
        (axis) =>
          low[axis] >= min[axis] - BESIDE_METERS * 2 && high[axis] <= max[axis] + BESIDE_METERS * 2,
      );
    const whole = facesOf(({ part, isEdge }, face) => !isEdge && isWholeFace(part, face));
    const onSurface = group.filter(({ isEdge }) => !isEdge);
    const { material, deepest } = !areSolid
      ? { material: "other" as const, deepest: 0 }
      : onSurface.length > 0
        ? { material: materialAt(onSurface, ours, theirs), deepest: 0 }
        : materialIn(min, max, ours, theirs);
    const farthest = Math.max(deepest, farthestOf(group, across, ours, theirs));
    // The wall of a hole in a thin sheet is as near to the sheet as the meshes may be apart.
    const beside = facesOf(({ part, isEdge }, face) => isEdge && isWithin(boxesOf(part)[face]!));
    return {
      min,
      max,
      // With no other part left, all of it is gone or new.
      off: Number.isFinite(farthest) ? farthest : across,
      material,
      faceIds: whole.faceIds.length > 0 ? whole.faceIds : beside.faceIds,
      featureIds: whole.featureIds.length > 0 ? whole.featureIds : beside.featureIds,
    };
  });
  for (const { part, min, max } of ofOtherKind(difference.theirs, difference.ours))
    places.push({
      min,
      max,
      off: 0,
      material: "other",
      faceIds: [...part.faceIds],
      featureIds: [],
    });
  if (places.length === 0) return null;
  return {
    how: difference.first.text,
    places: {
      _tag: "differs",
      places: places.slice(0, MAX_PLACES),
      placeCount: places.length + groups.slice(MAX_PLACES).length,
      parts: { here: here.length, onshape: there.length },
    },
  };
};
