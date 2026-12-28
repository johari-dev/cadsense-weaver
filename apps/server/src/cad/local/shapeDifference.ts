import type { CadModelHeader } from "@t3tools/contracts";

/** Both shapes are meshes, which stray from the true surface: by this much, */
const LENGTH_METERS = 1e-4;
/** and on a large face by this share of its size, because Onshape's coarser meshes do. */
const LENGTH_SHARE = 0.002;
/** Flat sides cut the corners of a round face. What its round edges cut off is known, see `Whole`. */
const AREA_SHARE = 0.02;
/** 0.01 square millimeters. A smaller face may get no triangles, and then has no place. */
const AREA_SQUARE_METERS = 1e-8;

/** What follows from a few normals or corners is no more than close to how far a curve is from a mesh. */
const CURVE_MARGIN = 2;
/** Of its chord, for the height of an arc that Onshape draws as a single one. It has a vertex every 15 degrees. */
const MAX_ARC_SHARE = 0.04;
/** An arc is held against ours in so many straight parts, */
const ARC_PARTS = 8;
/** and by this share of its height a curve that is no circle, such as an oval, can differ from one. */
const ARC_TOLERANCE_SHARE = 0.25;
/** On a curve that is no circle, the two ends of a chord say different heights: so much of that is allowed. */
const UNEVEN_SHARE = 0.25;
/** The normals of a flat face are as good as the same. */
const FLAT_METERS = 1e-7;
/**
 * Our own meshes are fine. Their edges stay within half of `LENGTH_METERS`, but the triangles on a narrow
 * round face stray by this much more, and by what the normals of that face show on a large one. Those are
 * averages, so nothing else is concluded from them.
 */
const OUR_HEIGHT_METERS = 1e-4;
/** So many pieces are looked at one by one. */
const LEAF_SIZE = 8;

export type Vector = readonly [number, number, number];
/** A face with what lies between its round edges and the chords of those, or without it in a hole. */
interface Whole {
  readonly area: number;
  readonly middle: Vector;
}
interface Face {
  /** Zero for a face too small for its mesh to have a triangle. */
  readonly area: number;
  readonly middle: Vector;
  /** From one corner of its box to the other. */
  readonly size: number;
  /** How far its flat triangles are at most from the round face they stand for. */
  readonly height: number;
  /** The same by both ends of each side alone, for our own normals: at the tip of a cone, one is far off. */
  readonly leastHeight: number;
  readonly whole: Whole;
}
/** What a mesh knows of the true surface of a part, where it stands in the Part Studio. */
export interface Drawn {
  /** Four numbers each: a place, and how far from it the true shape may be. A vertex is right on it. */
  readonly places: ReadonlyArray<number>;
  /** Ten numbers each: a triangle, and how far from it the true shape may be. A line has its end twice. */
  readonly pieces: ReadonlyArray<number>;
  /** For each piece of a surface, which of the part's faces it is on. */
  readonly faceOf: ReadonlyArray<number>;
}
export interface Part extends Pick<CadModelHeader["parts"][number], "faceIds" | "faceFeatureIds"> {
  readonly faces: ReadonlyArray<Face>;
  /** Only worked out for a part whose faces are the same. */
  readonly drawn: () => { readonly surface: Drawn; readonly chords: ReadonlyArray<Chord> };
  /** Undefined when the file does not say, as those from before it did. */
  readonly isSolid: boolean | undefined;
}

const once = <A>(make: () => A) => {
  let made: { readonly value: A } | undefined;
  return () => (made ??= { value: make() }).value;
};
const distance = (a: Vector, b: Vector) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const middleOf = (all: ReadonlyArray<Vector>) =>
  ([0, 1, 2] as const).map(
    (axis) => all.reduce((sum, one) => sum + one[axis], 0) / all.length,
  ) as unknown as Vector;
const SIDES = [
  [0, 1],
  [1, 2],
  [2, 0],
] as const;

/** A straight piece of an edge that may be round. Its two ends are on the true edge. */
export interface Chord {
  readonly from: Vector;
  readonly to: Vector;
  /** Of the edge over it, at most. */
  readonly maxHeight: number;
  /** Of each of Onshape's faces beside it, the normals at its two ends. Those are exact. */
  readonly normals: ReadonlyArray<readonly [Vector, Vector]>;
  /** The faces beside it, as far as they share its two ends. */
  readonly faces: ReadonlyArray<number>;
}
/** One of Onshape's chords and what is known of the faces that have it as a side. */
interface Border extends Chord {
  readonly beside: Array<{
    readonly face: number;
    readonly normals: readonly [Vector, Vector];
    /** Which way the face lies: the cross product of the chord and the normal, times this, points out of it. */
    readonly out: number;
  }>;
  /** How far the arc over it goes from it, by the chords next to it in the same edge. Null without any. */
  readonly over: Vector | null;
}
/** The same for both lists of points, though each was rounded on its own. */
const keyOf = (from: Vector, to: Vector) =>
  [...from, ...to].map((value) => Math.round(value * 1e6 + 0.3)).join();
/**
 * How high a surface is over the line between two of its points, along its normal. Only as far as it
 * bends along that line: a long bar does not bend along its length, however much it does across.
 */
const heightOver = (from: Vector, to: Vector, normalFrom: Vector, normalTo: Vector) =>
  (dot(to, normalTo) - dot(from, normalTo) - dot(to, normalFrom) + dot(from, normalFrom)) / 8;
/**
 * How high an edge is over its chord along the normal of a face beside it, by either end. Both are the
 * same for an arc. Where a face comes to a point, as a cone does, its normal there says nothing.
 */
const heightsBy = (along: Vector, [atFrom, atTo]: readonly [Vector, Vector]) =>
  [-dot(atFrom, along) / 4, dot(atTo, along) / 4] as const;
/**
 * How far the arc over a chord goes from it, by the normals of the two faces beside it. Faces that pass
 * into each other say the same, and nothing about the direction between them. Then its neighbors tell.
 */
const arcOver = ({ from, to, beside, over: byNeighbors }: Border): Vector | null => {
  const [one, other] = beside;
  if (one === undefined || other === undefined || beside.length > 2) return null;
  const along: Vector = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const [a, b] = [middleOf(one.normals), middleOf(other.normals)];
  const [highA, highB] = [one, other].map(({ normals }) => {
    const [first, second] = heightsBy(along, normals);
    const mean = (first + second) / 2;
    return Math.abs(first - second) <= Math.abs(mean) ? mean : 0;
  }) as [number, number];
  const both = dot(a, b);
  const apart = dot(a, a) * dot(b, b) - both * both;
  if (apart < 0.05) return byNeighbors;
  const [byA, byB] = [
    (highA * dot(b, b) - highB * both) / apart,
    (highB * dot(a, a) - highA * both) / apart,
  ];
  const over: Vector = [byA * a[0] + byB * b[0], byA * a[1] + byB * b[1], byA * a[2] + byB * b[2]];
  return Math.hypot(...over) <= MAX_ARC_SHARE * Math.hypot(...along) ? over : null;
};
/** How much a line bends at `at`, by one over the radius, towards the middle of that circle. */
const bendAt = (before: Vector, at: Vector, after: Vector): Vector => {
  const [one, other] = [distance(before, at), distance(at, after)];
  return ([0, 1, 2] as const).map(
    (axis) =>
      (2 * ((after[axis] - at[axis]) / other - (at[axis] - before[axis]) / one)) / (one + other),
  ) as unknown as Vector;
};
/** By how much a line changes its direction at `at`, in radians. */
const turnAt = (before: Vector, at: Vector, after: Vector) => {
  const one: Vector = [at[0] - before[0], at[1] - before[1], at[2] - before[2]];
  const other: Vector = [after[0] - at[0], after[1] - at[1], after[2] - at[2]];
  return Math.atan2(Math.hypot(...cross(one, other)), dot(one, other));
};

/** These faces with what they are as a whole. */
const withWhole = (
  faces: ReadonlyArray<Face>,
  borders: ReadonlyArray<Border>,
  overOf: (border: Border) => Vector | null,
) => {
  const added = faces.map(() => ({ area: 0, sum: [0, 0, 0] as [number, number, number] }));
  for (const border of borders) {
    const over = overOf(border);
    if (over === null) continue;
    const { from, to } = border;
    const along: Vector = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const middle = middleOf([from, to]);
    for (const { face, normals, out } of border.beside) {
      // An edge that only bends across a face, as on the wall of a cylinder, takes nothing from it.
      const area = (2 / 3) * out * dot(over, cross(along, middleOf(normals)));
      const here = added[face]!;
      here.area += area;
      for (const axis of [0, 1, 2] as const)
        here.sum[axis] += area * (middle[axis] + 0.4 * over[axis]);
    }
  }
  return faces.map((face, index): Face => {
    const { area: more, sum } = added[index]!;
    const area = face.area + more;
    if (face.area === 0 || area <= 0) return face;
    const middle = ([0, 1, 2] as const).map(
      (axis) => (face.area * face.middle[axis] + sum[axis]) / area,
    ) as unknown as Vector;
    return { ...face, whole: { area, middle } };
  });
};

/** Every face of every part where it stands in the Part Studio, from the bytes of our file or Onshape's. */
export const measureModel = (file: Uint8Array, isOurs: boolean): ReadonlyArray<Part> => {
  const start = 8 + new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const { meshes, parts, sections } = JSON.parse(
    new TextDecoder().decode(file.subarray(8, start)),
  ) as CadModelHeader;
  // A copy with a buffer of its own. A file read by Node is often a view into a shared one, and so is
  // its `slice`.
  const { buffer } = new Uint8Array(file.subarray(start));
  const { positions, normals, indices, faceEnds, edgePoints: lines, edgeEnds } = sections;
  const points = new Float32Array(buffer, positions.byteOffset, positions.length);
  const directions = new Int16Array(buffer, normals.byteOffset, normals.length);
  const corners = new Uint32Array(buffer, indices.byteOffset, indices.length);
  const ends = new Uint32Array(buffer, faceEnds.byteOffset, faceEnds.length);

  const vectorAt = (list: Float32Array, at: number): Vector => [
    list[at]!,
    list[at + 1]!,
    list[at + 2]!,
  ];
  const normalAt = (vertex: number): Vector => [
    directions[vertex * 4]! / 32767,
    directions[vertex * 4 + 1]! / 32767,
    directions[vertex * 4 + 2]! / 32767,
  ];
  const edgePoints = new Float32Array(buffer, lines.byteOffset, lines.length);
  const lineEnds = new Uint32Array(buffer, edgeEnds.byteOffset, edgeEnds.length);
  const chordsOf = meshes.map((mesh) => {
    const chords: Array<Border> = [];
    for (let edge = 0; edge < mesh.edges.count; edge += 1) {
      const first = edge === 0 ? 0 : lineEnds[mesh.edges.start + edge - 1]!;
      const line: Array<Vector> = [];
      for (let at = first; at < lineEnds[mesh.edges.start + edge]!; at += 1) {
        const point = vectorAt(edgePoints, mesh.edgePoints.start + at * 3);
        const last = line.at(-1);
        // Onshape gives the points within an edge twice, one after the other.
        if (last === undefined || distance(last, point) > 0) line.push(point);
      }
      const turns = line.map((point, at) =>
        at === 0 || at === line.length - 1 ? 0 : turnAt(line[at - 1]!, point, line[at + 1]!),
      );
      for (const [at, to] of line.slice(1).entries()) {
        const from = line[at]!;
        const turn = Math.max(turns[at]!, turns[at + 1]!);
        const share = line.length === 2 ? MAX_ARC_SHARE : (CURVE_MARGIN / 2) * Math.tan(turn / 4);
        const length = distance(from, to);
        const bends = [
          ...(at > 0 ? [bendAt(line[at - 1]!, from, to)] : []),
          ...(at + 2 < line.length ? [bendAt(from, to, line[at + 2]!)] : []),
        ];
        const bend = middleOf(bends);
        const over =
          bends.length === 0
            ? null
            : (bend.map((value) => (-value * length ** 2) / 8) as unknown as Vector);
        chords.push({
          from,
          to,
          maxHeight: share * length,
          normals: [],
          faces: [],
          beside: [],
          over,
        });
      }
    }
    return chords;
  });
  const facesOf = meshes.map((mesh, index) => {
    const chordsAt = Map.groupBy(chordsOf[index]!, ({ from, to }) => keyOf(from, to));
    const drawn = Array.from({ length: mesh.faces.count }, (_, face): Face => {
      const at = (corner: number, axis: 0 | 1 | 2) =>
        points[mesh.positions.start + corners[mesh.indices.start + corner]! * 3 + axis]!;
      let area = 0;
      let height = 0;
      let leastHeight = 0;
      const sum: [number, number, number] = [0, 0, 0];
      const min: [number, number, number] = [Infinity, Infinity, Infinity];
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      const first = face === 0 ? 0 : ends[mesh.faces.start + face - 1]!;
      for (let corner = first; corner < ends[mesh.faces.start + face]!; corner += 3) {
        const side = (to: 1 | 2, axis: 0 | 1 | 2) => at(corner + to, axis) - at(corner, axis);
        const [ax, ay, az] = [side(1, 0), side(1, 1), side(1, 2)];
        const [bx, by, bz] = [side(2, 0), side(2, 1), side(2, 2)];
        const piece = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
        area += piece;
        const three = [corner, corner + 1, corner + 2].map(
          (one) => corners[mesh.indices.start + one]!,
        );
        const [places, normalsHere] = [
          three.map((vertex) => vectorAt(points, mesh.positions.start + vertex * 3)),
          three.map((vertex) => normalAt(mesh.positions.start / 3 + vertex)),
        ];
        const facing = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx] as const;
        const winding = Math.sign(dot(facing, normalsHere[0]!));
        for (const [one, other] of SIDES) {
          const over = heightOver(
            places[one]!,
            places[other]!,
            normalsHere[one]!,
            normalsHere[other]!,
          );
          height = Math.max(height, Math.abs(over));
          const along: Vector = [
            places[other]![0] - places[one]![0],
            places[other]![1] - places[one]![1],
            places[other]![2] - places[one]![2],
          ];
          const byEnds = heightsBy(along, [normalsHere[one]!, normalsHere[other]!]);
          leastHeight = Math.max(leastHeight, Math.min(...byEnds.map(Math.abs)));
          for (const [from, to] of chordsAt.size === 0
            ? []
            : ([
                [one, other],
                [other, one],
              ] as const))
            for (const chord of chordsAt.get(keyOf(places[from]!, places[to]!)) ?? []) {
              chord.beside.push({
                face,
                normals: [normalsHere[from]!, normalsHere[to]!],
                out: (one === from ? 1 : -1) * winding,
              });
            }
        }
        for (const axis of [0, 1, 2] as const) {
          const values = [at(corner, axis), at(corner + 1, axis), at(corner + 2, axis)] as const;
          sum[axis] += (piece * (values[0] + values[1] + values[2])) / 3;
          min[axis] = Math.min(min[axis], ...values);
          max[axis] = Math.max(max[axis], ...values);
        }
      }
      const middle = sum.map((value) => (area === 0 ? 0 : value / area));
      const size = area === 0 ? 0 : distance(min, max);
      return {
        area,
        middle: middle as unknown as Vector,
        whole: { area, middle: middle as unknown as Vector },
        size,
        height: isOurs ? OUR_HEIGHT_METERS : height,
        leastHeight,
      };
    });
    // Our edges are drawn with many chords, and our normals are not exact.
    return withWhole(drawn, chordsOf[index]!, isOurs ? ({ over }) => over : arcOver);
  });
  const drawPart = ({ mesh, transform: t }: CadModelHeader["parts"][number]) => {
    const own = meshes[mesh]!;
    const place = ([x, y, z]: Vector): Vector => [
      t[0]! * x + t[4]! * y + t[8]! * z + t[12]!,
      t[1]! * x + t[5]! * y + t[9]! * z + t[13]!,
      t[2]! * x + t[6]! * y + t[10]! * z + t[14]!,
    ];
    const origin = place([0, 0, 0]);
    const turned = (normal: Vector) => {
      const [x, y, z] = place(normal);
      return [x - origin[0], y - origin[1], z - origin[2]] as const;
    };
    const chords = chordsOf[mesh]!.map(({ from, to, maxHeight, beside }): Chord => ({
      from: place(from),
      to: place(to),
      maxHeight,
      faces: beside.map(({ face }) => face),
      normals: beside.map(({ normals: [one, other] }) => [turned(one), turned(other)]),
    }));

    const surface = {
      places: [] as Array<number>,
      pieces: [] as Array<number>,
      faceOf: [] as Array<number>,
    };
    const used = new Set<number>();
    let face = 0;
    for (let at = 0; at < own.indices.count; at += 3) {
      while (at >= ends[own.faces.start + face]!) face += 1;
      const vertices = [0, 1, 2].map((corner) => corners[own.indices.start + at + corner]!);
      const three = vertices.map((vertex) => vectorAt(points, own.positions.start + vertex * 3));
      const normalsHere = vertices.map((vertex) => normalAt(own.positions.start / 3 + vertex));
      // Of ours, one triangle can hide what the others of its face show.
      const highest = isOurs
        ? facesOf[mesh]![face]!.leastHeight
        : Math.max(
            ...SIDES.map(([one, other]) =>
              Math.abs(
                heightOver(three[one]!, three[other]!, normalsHere[one]!, normalsHere[other]!),
              ),
            ),
          );
      // In the middle of a triangle the surface is at most a third higher than over its sides.
      const slack = (isOurs ? OUR_HEIGHT_METERS : 0) + CURVE_MARGIN * (4 / 3) * highest;
      surface.pieces.push(...three.flatMap(place), slack);
      surface.faceOf.push(face);
      surface.places.push(...place(middleOf(three)), slack);
      for (const [corner, vertex] of vertices.entries()) {
        if (used.has(vertex)) continue;
        used.add(vertex);
        surface.places.push(...place(three[corner]!), 0);
      }
    }

    return { surface, chords };
  };
  return parts.map(({ isSolid, ...part }) => {
    const t = part.transform;
    const place = ([x, y, z]: Vector) =>
      ([0, 1, 2] as const).map(
        (row) => t[row]! * x + t[4 + row]! * y + t[8 + row]! * z + t[12 + row]!,
      ) as unknown as Vector;
    return {
      isSolid,
      faceIds: part.faceIds,
      faceFeatureIds: part.faceFeatureIds,
      drawn: once(() => drawPart(part)),
      faces: facesOf[part.mesh]!.map(({ middle, whole, ...face }) => ({
        ...face,
        middle: place(middle),
        whole: { area: whole.area, middle: place(whole.middle) },
      })),
    };
  });
};

/**
 * Gives each one it is called with an item of its own that fits, moving earlier ones to another where
 * that makes room. False when there is none. So neither the order nor rounding decides who gets one.
 */
export const makePairing = <A>(items: ReadonlyArray<A>, fits: (item: A, one: A) => boolean) => {
  const holders = new Map<A, A>();
  const fitting = new Map<A, ReadonlyArray<A>>();
  const place = (one: A, tried: Set<A>): boolean => {
    const choices = fitting.get(one) ?? items.filter((item) => fits(item, one));
    fitting.set(one, choices);
    const given =
      choices.find((item) => !holders.has(item)) ??
      choices.find((item) => {
        if (tried.has(item)) return false;
        tried.add(item);
        return place(holders.get(item)!, tried);
      });
    if (given === undefined) return false;
    holders.set(given, one);
    return true;
  };
  return {
    findTwin: (one: A) => place(one, new Set()),
    /** Whether nothing holds it by now. */
    isFree: (item: A) => !holders.has(item),
  };
};

/** Whether two faces are as large and in the same place, as far as their meshes can tell. */
export const isSameFace = (ours: Face, theirs: Face) => {
  // One mesh can have a triangle for a sliver where the other has none.
  const [tiny, sliver] = [AREA_SQUARE_METERS, 10 * AREA_SQUARE_METERS];
  if (theirs.area <= tiny) return ours.area <= sliver;
  if (ours.area === 0) return theirs.area <= sliver;
  const isClose = (one: Whole, other: Whole) =>
    distance(one.middle, other.middle) <=
    LENGTH_METERS + LENGTH_SHARE * theirs.size + ours.height + theirs.height;
  const isAsLarge = (area: number, least: number, most: number) =>
    area >= least * (1 - AREA_SHARE) - AREA_SQUARE_METERS &&
    area <= most * (1 + AREA_SHARE) + AREA_SQUARE_METERS;
  if (theirs.height <= FLAT_METERS)
    return (
      isAsLarge(ours.whole.area, theirs.whole.area, theirs.whole.area) &&
      isClose(ours.whole, theirs.whole)
    );
  // On a round face, triangles can make up for what its edges cut off, so it can be either of the two.
  const areas = [theirs.area, theirs.whole.area];
  return (
    isAsLarge(ours.area, Math.min(...areas), Math.max(...areas)) &&
    (isClose(ours, theirs) || isClose(ours, theirs.whole))
  );
};

const hasSameFaces = ({ faces: ours }: Part, { faces: theirs }: Part) =>
  ours.length === theirs.length && theirs.every(makePairing(ours, isSameFace).findTwin);

/** A closed surface has the faces of a solid, and what is cut from it comes out differently. */
const isSameKind = (ours: Part, theirs: Part) =>
  ours.isSolid === undefined || theirs.isSolid === undefined || ours.isSolid === theirs.isSolid;

/** The square of how far a point is from the triangle that starts at `at` in `list`. */
export const squaredDistance = (
  list: ReadonlyArray<number>,
  at: number,
  x: number,
  y: number,
  z: number,
) => {
  const [ax, ay, az] = [list[at]!, list[at + 1]!, list[at + 2]!];
  const [ux, uy, uz] = [list[at + 3]! - ax, list[at + 4]! - ay, list[at + 5]! - az];
  const [vx, vy, vz] = [list[at + 6]! - ax, list[at + 7]! - ay, list[at + 8]! - az];
  const [px, py, pz] = [x - ax, y - ay, z - az];
  const [uu, uv, vv] = [
    ux * ux + uy * uy + uz * uz,
    ux * vx + uy * vy + uz * vz,
    vx * vx + vy * vy + vz * vz,
  ];
  const [pu, pv] = [px * ux + py * uy + pz * uz, px * vx + py * vy + pz * vz];
  const to = (s: number, t: number) =>
    (px - s * ux - t * vx) ** 2 + (py - s * uy - t * vy) ** 2 + (pz - s * uz - t * vz) ** 2;
  const within = (value: number) => Math.min(1, Math.max(0, value));
  const area = uu * vv - uv * uv;
  if (area > 0) {
    const [s, t] = [(vv * pu - uv * pv) / area, (uu * pv - uv * pu) / area];
    if (s >= 0 && t >= 0 && s + t <= 1) return to(s, t);
  }
  // Beside it, the nearest place is on one of its sides.
  const along = uu - 2 * uv + vv;
  const third = along === 0 ? 0 : within((uu - uv - pu + pv) / along);
  return Math.min(
    to(uu === 0 ? 0 : within(pu / uu), 0),
    to(0, vv === 0 ? 0 : within(pv / vv)),
    to(1 - third, third),
  );
};

/** So many places at most are measured to say by how much two shapes differ. */
const MAX_MEASURED = 200;
const inMillimeters = (length: number) => `${Math.round(length * 1e5) / 100} mm`;
const nameOf = (at: Vector) => `(${at.map((value) => Math.round(value * 1e4) / 10).join(", ")}) mm`;

/** Finds which of these pieces are near a place. */
export const treeOf = (pieces: ReadonlyArray<number>) => {
  const count = pieces.length / 10;
  // The box around each piece, as far as the true shape can be from it.
  const boxes = new Float64Array(count * 6);
  for (let piece = 0; piece < count; piece += 1)
    for (const axis of [0, 1, 2]) {
      const at = piece * 10 + axis;
      const reach = pieces[piece * 10 + 9]! + LENGTH_METERS;
      const [a, b, c] = [pieces[at]!, pieces[at + 3]!, pieces[at + 6]!];
      boxes[piece * 6 + axis] = Math.min(a, b, c) - reach;
      boxes[piece * 6 + 3 + axis] = Math.max(a, b, c) + reach;
    }

  // A tree of boxes, each around those below it, so that a place is held against few pieces.
  const order = Uint32Array.from({ length: count }, (_, piece) => piece);
  const nodes: Array<number> = [];
  const build = (start: number, end: number): number => {
    const node = nodes.length;
    const [low, high] = [
      [Infinity, Infinity, Infinity],
      [-Infinity, -Infinity, -Infinity],
    ];
    for (let at = start; at < end; at += 1)
      for (const axis of [0, 1, 2]) {
        low[axis] = Math.min(low[axis]!, boxes[order[at]! * 6 + axis]!);
        high[axis] = Math.max(high[axis]!, boxes[order[at]! * 6 + 3 + axis]!);
      }
    // The box, then the range of pieces, then the second child. The first one follows at once.
    nodes.push(...low, ...high, start, end, 0);
    if (end - start <= LEAF_SIZE) return node;
    const sizes = [0, 1, 2].map((axis) => high[axis]! - low[axis]!);
    const axis = sizes.indexOf(Math.max(...sizes));
    const middleAt = (piece: number) => boxes[piece * 6 + axis]! + boxes[piece * 6 + 3 + axis]!;
    order.subarray(start, end).sort((one, other) => middleAt(one) - middleAt(other));
    const half = (start + end) >> 1;
    build(start, half);
    nodes[node + 8] = build(half, end);
    return node;
  };
  build(0, count);

  const isOn = (piece: number, x: number, y: number, z: number, own: number) => {
    const reach = LENGTH_METERS + own + pieces[piece * 10 + 9]!;
    return squaredDistance(pieces, piece * 10, x, y, z) <= reach * reach;
  };
  let last = 0;
  /** Goes through the pieces whose box a ball reaches, until one is the one looked for. */
  const find = (at: Vector, radius: number, isIt: (piece: number) => boolean) => {
    const [x, y, z] = at;
    const open = count > 0 ? [0] : [];
    for (let node = open.pop(); node !== undefined; node = open.pop()) {
      if (
        x + radius < nodes[node]! ||
        y + radius < nodes[node + 1]! ||
        z + radius < nodes[node + 2]! ||
        x - radius > nodes[node + 3]! ||
        y - radius > nodes[node + 4]! ||
        z - radius > nodes[node + 5]!
      )
        continue;
      const [start, end, second] = [nodes[node + 6]!, nodes[node + 7]!, nodes[node + 8]!];
      if (second !== 0) {
        open.push(second, node + 9);
        continue;
      }
      for (let index = start; index < end; index += 1)
        if (isIt(order[index]!)) {
          last = order[index]!;
          return true;
        }
    }
    return false;
  };
  /** Whether the true shape can be at a place that is itself this far from the true shape at most. */
  const holds = (at: Vector, own: number) => {
    const isHere = (piece: number) => isOn(piece, at[0], at[1], at[2], own);
    // The next place is mostly near the last one.
    return count > 0 && (isHere(last) || find(at, own, isHere));
  };
  /** The place that is farthest from all pieces, of those that are too far. Null when there is none. */
  const farthest = (places: ReadonlyArray<number>) => {
    const outside: Array<{ readonly at: Vector; readonly own: number }> = [];
    for (let place = 0; place < places.length; place += 4) {
      const at: Vector = [places[place]!, places[place + 1]!, places[place + 2]!];
      if (!holds(at, places[place + 3]!)) outside.push({ at, own: places[place + 3]! });
    }
    const step = Math.ceil(outside.length / MAX_MEASURED) || 1;
    let worst: { readonly at: Vector; readonly by: number; readonly allowed: number } | null = null;
    for (const { at, own } of outside.filter((_, index) => index % step === 0)) {
      let [by, allowed] = [Infinity, 0];
      for (let piece = 0; piece < count; piece += 1) {
        const away = Math.sqrt(squaredDistance(pieces, piece * 10, at[0], at[1], at[2]));
        if (away < by) [by, allowed] = [away, LENGTH_METERS + own + pieces[piece * 10 + 9]!];
      }
      if (worst === null || by > worst.by) worst = { at, by, allowed };
    }
    return worst;
  };
  return { find, holds, farthest, count };
};
type Tree = ReturnType<typeof treeOf>;

/** One of our chords, or a part of one of Onshape's arcs, as a piece with its end twice. */
const lineOf = (from: Vector, to: Vector, slack: number) => [...from, ...to, ...to, slack];

/** Of its height, how much of an arc there is after so many of its parts: none at its ends. */
const liftAt = (part: number) => 4 * (part / ARC_PARTS) * (1 - part / ARC_PARTS);
/** How far a curve that is no circle can be from the arc there. Its ends are Onshape's own points. */
const toleranceAt = (part: number, height: number) => ARC_TOLERANCE_SHARE * height * liftAt(part);

/**
 * Whether an edge that goes this far over the middle of its chord can lie in Onshape's faces beside it. It
 * has to leave each end at a right angle to their normals, as a circle does. One end is enough, since where
 * a face comes to a point, the other one says nothing. For another curve, both together tell the height.
 */
const fitsFaces = ({ from, to, normals }: Chord, over: Vector) => {
  const along: Vector = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const height = Math.hypot(...over);
  // By this much less, a circle is steeper at the ends of its chord than a parabola.
  const roundness = 1 - ((2 * height) / Math.hypot(...along)) ** 2;
  return normals.every((pair) => {
    const [first, second] = heightsBy(along, pair).map(
      (one, end) => one * roundness - dot(pair[end]!, over),
    ) as [number, number];
    if (Math.min(Math.abs(first), Math.abs(second)) <= LENGTH_METERS) return true;
    const uneven = Math.abs(first - second) / 2;
    return (
      uneven <= 2 * LENGTH_METERS + ARC_TOLERANCE_SHARE * height &&
      Math.abs(first + second) / 2 <= LENGTH_METERS + UNEVEN_SHARE * uneven
    );
  });
};

/**
 * What one of Onshape's chords stands for, by our own edges, which are drawn finely: the straight line, or
 * one short arc over it. Nothing when ours have neither, and so another edge or none between its ends. Both
 * for a sliver between the two, for which Onshape has the same chord twice.
 */
const readChord = (chord: Chord, ourChords: ReadonlyArray<Chord>, ours: Tree) => {
  const { from, to, maxHeight } = chord;
  const along: Vector = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const middle = middleOf([from, to]);
  const arcs: Array<{
    readonly points: ReadonlyArray<Vector>;
    readonly over: Vector;
    readonly height: number;
  }> = [];
  ours.find(middle, maxHeight + LENGTH_METERS, (piece) => {
    // Where our edge passes over the middle of the chord tells how high the arc would be.
    const one = ourChords[piece]!;
    const [before, after] = [dot(one.from, along), dot(one.to, along)];
    const share = before === after ? 0 : (dot(middle, along) - before) / (after - before);
    if (share < -1e-6 || share > 1 + 1e-6) return false;
    const over = ([0, 1, 2] as const).map(
      (axis) => one.from[axis] + share * (one.to[axis] - one.from[axis]) - middle[axis],
    ) as unknown as Vector;
    const height = Math.hypot(...over);
    if (height > maxHeight + LENGTH_METERS) return false;
    if (arcs.some((known) => distance(known.over, over) <= LENGTH_METERS)) return false;
    const points = Array.from({ length: ARC_PARTS + 1 }, (_, part) => {
      const at = part / ARC_PARTS;
      return ([0, 1, 2] as const).map(
        (axis) => from[axis] + at * along[axis] + liftAt(part) * over[axis],
      ) as unknown as Vector;
    });
    const isOurs = points.every((point, part) => ours.holds(point, toleranceAt(part, height)));
    if (isOurs && fitsFaces(chord, over)) arcs.push({ points, over, height });
    // There can be another one.
    return false;
  });
  return arcs;
};

/** Says where and by how much something is off. Its numbers tell whether the tolerances here are right. */
const describe = (what: string, off: NonNullable<ReturnType<Tree["farthest"]>>) =>
  `${what} at ${nameOf(off.at)} is ${off.by === Infinity ? "missing" : `${inMillimeters(off.by)} off`}, where ${inMillimeters(off.allowed)} would count as the same`;

/** What of a difference can be said to people, and where it is, when that is known. */
export interface Difference {
  readonly text: string;
  readonly at: Vector | null;
  /** How far off it is there. Null when that is not known, or something is missing altogether. */
  readonly by: number | null;
}
const differenceAt = (
  what: string,
  off: NonNullable<ReturnType<Tree["farthest"]>>,
): Difference => ({
  text: describe(what, off),
  at: off.at,
  by: off.by === Infinity ? null : off.by,
});

/** Every one of Onshape's chords, read by our edges. */
export const readEdges = (ours: Part, theirs: Part) => {
  const [one, other] = [ours.drawn(), theirs.drawn()];
  const ourEdges = treeOf(one.chords.flatMap(({ from, to }) => lineOf(from, to, 0)));
  const edges: Array<number> = [];
  /** Between an arc and its chord, where one mesh has surface and the other may have none. */
  const gaps: Array<number> = [];
  /** Those that ours have nothing for. */
  const unread: Array<Chord> = [];
  for (const chord of other.chords) {
    const arcs = readChord(chord, one.chords, ourEdges);
    if (arcs.length === 0) unread.push(chord);
    for (const { points, height } of arcs)
      for (const [at, next] of points.slice(1).entries()) {
        const slack = Math.max(toleranceAt(at, height), toleranceAt(at + 1, height));
        edges.push(...lineOf(points[at]!, next, slack));
        if (height > LENGTH_METERS) gaps.push(...chord.from, ...points[at]!, ...next, height);
      }
  }
  return { ourEdges, edges, gaps, unread };
};

/**
 * Faces can keep their size and middle and still be others, such as those of an oval that is turned.
 * But then some place of one surface, or of one's edges, is not on the other's. Null when all are.
 */
const surfaceDifference = (ours: Part, theirs: Part): Difference | null => {
  const [one, other] = [ours.drawn(), theirs.drawn()];
  const { ourEdges, edges, gaps, unread } = readEdges(ours, theirs);
  const [chord] = unread;
  if (chord !== undefined) {
    const { from, to } = chord;
    // Its ends are on Onshape's true edge. In between, an arc over it can be off by its height.
    const places = [0, 1, ...Array.from({ length: ARC_PARTS }, (_, part) => part / ARC_PARTS)].map(
      (share) => [...from.map((value, axis) => value + share * (to[axis]! - value)), 0],
    );
    const off = ourEdges.farthest(places.slice(0, 2).flat()) ?? ourEdges.farthest(places.flat());
    const which = `Onshape's edge from ${nameOf(from)} to ${nameOf(to)}`;
    if (off !== null) return differenceAt(`${which},`, off);
    const bend = Math.max(
      0,
      ...chord.normals.map(([atFrom, atTo]) => Math.abs(heightOver(from, to, atFrom, atTo))),
    );
    const text = `${which} is another curve here, and ${inMillimeters(bend)} from a straight line there`;
    return { text, at: middleOf([from, to]), by: null };
  }
  const ourPlaces = one.chords.flatMap(({ from, to }) => [
    ...from,
    0,
    ...to,
    0,
    ...middleOf([from, to]),
    0,
  ]);
  const checks = [
    ["an edge here", edges, ourPlaces],
    ["the surface here", other.surface.pieces.concat(gaps), one.surface.places],
    ["Onshape's surface", one.surface.pieces.concat(gaps), other.surface.places],
  ] as const;
  for (const [what, pieces, places] of checks) {
    const off = treeOf(pieces).farthest(places);
    if (off !== null) return differenceAt(what, off);
  }
  return null;
};

const TWO_FOR_ONE = "two of Onshape's parts are like the same one here";

/** What tells two parts apart by the size, the middle and the number of their faces. */
const faceDifference = ({ faces: ours }: Part, { faces: theirs }: Part): Difference | null => {
  if (ours.length !== theirs.length)
    return { text: `a part has ${ours.length} faces, not ${theirs.length}`, at: null, by: null };
  const { findTwin } = makePairing(ours, isSameFace);
  const face = theirs.find((one) => !findTwin(one));
  if (face === undefined) return null;
  // Two sides of a wall can share their middle, so their size counts as well.
  const strangeness = (one: Face) =>
    distance(one.middle, face.middle) + Math.abs(Math.sqrt(one.area) - Math.sqrt(face.area));
  const nearest = ours.reduce((best, one) => (strangeness(one) < strangeness(best) ? one : best));
  const area = (value: number) => `${Math.round(value * 1e8) / 100} mm²`;
  const text = `a face of ${area(face.area)} in Onshape, with its middle at ${nameOf(face.middle)}, has ${area(nearest.area)} here and its middle ${inMillimeters(distance(nearest.middle, face.middle))} away`;
  return { text, at: face.middle, by: null };
};

/**
 * What tells the parts built here from Onshape's of the same features, and the parts that have no twin on
 * the other side. Null when nothing tells them apart. Every face that can be seen counts, by its size,
 * its middle and where its surface is, and so does whether a part is a solid.
 */
export const compareParts = (
  ours: ReadonlyArray<Part>,
  theirs: ReadonlyArray<Part>,
): {
  readonly first: Difference;
  readonly ours: ReadonlyArray<Part>;
  readonly theirs: ReadonlyArray<Part>;
} | null => {
  /** The one of ours that a part of Onshape's most likely is. */
  const nearestTo = (part: Part) => {
    const middle = (one: Part) => middleOf(one.faces.map((face) => face.middle));
    const strangeness = (one: Part) => Math.abs(one.faces.length - part.faces.length);
    const free = ours.filter((one) => !theirs.some((other) => hasSameFaces(one, other)));
    return (free.length > 0 ? free : ours).toSorted(
      (one, other) =>
        strangeness(one) - strangeness(other) ||
        distance(middle(one), middle(part)) - distance(middle(other), middle(part)),
    )[0];
  };
  const without = (isSame: (one: Part, other: Part) => boolean) => {
    const { findTwin, isFree } = makePairing(ours, isSame);
    const alone = theirs.filter((part) => !findTwin(part));
    return { theirs: alone, ours: ours.filter(isFree) };
  };
  const isLike = (one: Part, other: Part) => isSameKind(one, other) && hasSameFaces(one, other);
  const known = new Map<Part, Map<Part, Difference | null>>();
  const surfaces = (one: Part, other: Part) => {
    const found = known.get(one) ?? new Map<Part, Difference | null>();
    known.set(one, found);
    if (!found.has(other)) found.set(other, surfaceDifference(one, other));
    return found.get(other)!;
  };
  const different = without((one, other) => isLike(one, other) && surfaces(one, other) === null);
  if (different.theirs.length === 0 && different.ours.length === 0) return null;

  const more = (count: number) => (count === 1 ? "" : `, and ${count - 1} more parts differ`);
  const say = ({ text, ...where }: Difference, count: number) => ({
    ...different,
    first: { ...where, text: `${text}${more(count)}` },
  });
  if (ours.length !== theirs.length)
    return say(
      { text: `it has ${ours.length} parts, not ${theirs.length}`, at: null, by: null },
      1,
    );
  const byFaces = without(hasSameFaces).theirs;
  const [face] = byFaces;
  const twoForOne = { text: TWO_FOR_ONE, at: null, by: null };
  if (face !== undefined) {
    const nearest = nearestTo(face);
    return say((nearest && faceDifference(nearest, face)) ?? twoForOne, byFaces.length);
  }
  const [other] = without(isLike).theirs;
  if (other !== undefined) {
    const text = "a part is a surface in one and a solid in the other";
    return say({ text, at: middleOf(other.faces.map((one) => one.middle)), by: null }, 1);
  }
  const first = different.theirs[0]!;
  const [found = twoForOne] = ours
    .filter((one) => isLike(one, first))
    .flatMap((one) => surfaces(one, first) ?? []);
  return say(found, different.theirs.length);
};

// A pairing is enough to compare two shapes. Transferring a part id also
// needs a unique match in both directions, even for coincident copies.
export const twinsOf = (
  ours: ReadonlyArray<Part>,
  theirs: ReadonlyArray<Part>,
): ReadonlyMap<Part, Part> => {
  const twins = new Map<Part, Part>();
  const seen = new Set<Part>();
  for (const other of theirs) {
    const matches = ours.filter(
      (one) =>
        isSameKind(one, other) &&
        hasSameFaces(one, other) &&
        surfaceDifference(one, other) === null,
    );
    for (const one of matches) {
      if (seen.has(one)) twins.delete(one);
      else if (matches.length === 1) twins.set(one, other);
      seen.add(one);
    }
  }
  return twins;
};

/**
 * What tells the shape built here from Onshape's shape of the same features, or null when nothing
 * does. Null is a part without a shape.
 */
export const shapeDifference = (
  local: Uint8Array | null,
  onshape: Uint8Array | null,
): string | null =>
  compareParts(
    local === null ? [] : measureModel(local, true),
    onshape === null ? [] : measureModel(onshape, false),
  )?.first.text ?? null;
