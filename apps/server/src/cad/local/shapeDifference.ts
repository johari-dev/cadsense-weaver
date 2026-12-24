import type { CadModelHeader } from "@t3tools/contracts";

/** Both shapes are meshes, which stray from the true surface: by this much, */
const LENGTH_METERS = 1e-4;
/** and on a large face by this share of its size, because Onshape's coarser meshes do. */
const LENGTH_SHARE = 0.002;
/** Flat sides cut the corners of a round face, by less than this share of its area. */
const AREA_SHARE = 0.02;
/** 0.01 square millimeters. A smaller face may get no triangles, and then has no place. */
const AREA_SQUARE_METERS = 1e-8;

/** What follows from a few normals or corners is no more than close to how far a curve is from a mesh. */
const CURVE_MARGIN = 2;
/** Of its chord, for an arc that Onshape draws as a single one. It has a vertex every 15 degrees. */
const MAX_ARC_SHARE = 0.04;
/**
 * Our own meshes are fine, and stay this close to the true shape: twice what the mesher is told. Their
 * normals are averages over the triangles of a face, so nothing is concluded from those.
 */
const OUR_HEIGHT_METERS = 1e-4;
/** The square of the angle between two faces, in radians, from which on an edge between them is sharp. */
const SHARP_ANGLE_SQUARED = 4e-4;
/** So many pieces are looked at one by one. */
const LEAF_SIZE = 8;

type Vector = readonly [number, number, number];
interface Face {
  /** Zero for a face too small for its mesh to have a triangle. */
  readonly area: number;
  readonly middle: Vector;
  /** From one corner of its box to the other. */
  readonly size: number;
  /** How far its flat triangles are at most from the round face they stand for. */
  readonly height: number;
}
/** What a mesh knows of the true surface of a part, or of its edges, where it stands in the Part Studio. */
interface Drawn {
  /** Four numbers each: a place, and how far from it the true shape may be. A vertex is right on it. */
  readonly places: ReadonlyArray<number>;
  /** Ten numbers each: a triangle, and how far from it the true shape may be. A line has its end twice. */
  readonly pieces: ReadonlyArray<number>;
}
interface Part {
  readonly faces: ReadonlyArray<Face>;
  /** Only worked out for a part whose faces are the same. */
  readonly drawn: () => { readonly surface: Drawn; readonly edges: Drawn };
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

/** A straight piece of one of Onshape's edges, which may be round. */
interface Chord {
  readonly from: Vector;
  readonly to: Vector;
  /** By how much its edge turns at its ends, the larger one. Null for an edge of one piece. */
  readonly turn: number | null;
  /** The faces that meet here: how high each is over the chord, along its normal. */
  readonly beside: Array<{ readonly height: number; readonly normal: Vector }>;
}
/** Ten micrometers. Edges and faces come in two answers, whose numbers can differ a little. */
const SAME_PLACE_METERS = 1e-5;
const keyOf = (at: Vector) => at.map((value) => Math.round(value / SAME_PLACE_METERS)).join();
/** Under every key that a place next to it can have. */
const keysAround = (at: Vector) => {
  const near = SAME_PLACE_METERS / 4;
  const keys = [-near, near].flatMap((x) =>
    [-near, near].flatMap((y) =>
      [-near, near].map((z) => keyOf([at[0] + x, at[1] + y, at[2] + z])),
    ),
  );
  return new Set(keys);
};
/**
 * How high a surface is over the line between two of its points, along its normal. Only as far as it
 * bends along that line: a long bar does not bend along its length, however much it does across.
 */
const heightOver = (from: Vector, to: Vector, normalFrom: Vector, normalTo: Vector) =>
  (dot(to, normalTo) - dot(from, normalTo) - dot(to, normalFrom) + dot(from, normalFrom)) / 8;
/**
 * How high one of Onshape's edges is at most over its chord, and whether the surface ends or folds there.
 * A sharp edge lies on both of its faces, so it is where both heights are right. Where they pass smoothly
 * into each other, or are flat, or there is only one, they do not tell: then the turns of the edge do.
 */
const readChord = ({ from, to, turn, beside }: Chord) => {
  const length = distance(from, to);
  // The height of an arc over its chord. A single chord can be any arc that is short enough, so a line
  // that is drawn on a flat face and bows by less than that in ours is taken for the same one.
  const byTurn =
    turn === null ? MAX_ARC_SHARE * length : CURVE_MARGIN * (length / 2) * Math.tan(turn / 4);
  const heights: Array<number> = [];
  for (const [at, one] of beside.entries())
    for (const other of beside.slice(at + 1)) {
      const together = dot(one.normal, other.normal);
      const apart = 1 - together * together;
      // At a thin rim they point away from each other, and then it is as sharp as can be.
      if (together > 0 && apart < SHARP_ANGLE_SQUARED) continue;
      const square = one.height ** 2 + other.height ** 2 - 2 * together * one.height * other.height;
      heights.push(apart < 1e-6 ? byTurn : CURVE_MARGIN * Math.sqrt(Math.max(0, square) / apart));
    }
  return heights.length > 0
    ? { slack: Math.max(...heights), isOutline: true }
    : { slack: byTurn, isOutline: beside.length < 2 };
};
/** By how much a line changes its direction at `at`, in radians. */
const turnAt = (before: Vector, at: Vector, after: Vector) => {
  const one: Vector = [at[0] - before[0], at[1] - before[1], at[2] - before[2]];
  const other: Vector = [after[0] - at[0], after[1] - at[1], after[2] - at[2]];
  return Math.atan2(Math.hypot(...cross(one, other)), dot(one, other));
};

/** Every face of every part where it stands in the Part Studio, from the bytes of our file or Onshape's. */
const measureModel = (file: Uint8Array, isOurs: boolean): ReadonlyArray<Part> => {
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
  const facesOf = meshes.map((mesh) =>
    Array.from({ length: mesh.faces.count }, (_, face): Face => {
      const at = (corner: number, axis: 0 | 1 | 2) =>
        points[mesh.positions.start + corners[mesh.indices.start + corner]! * 3 + axis]!;
      let area = 0;
      let height = 0;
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
        for (const [one, other] of SIDES) {
          const over = heightOver(
            places[one]!,
            places[other]!,
            normalsHere[one]!,
            normalsHere[other]!,
          );
          height = Math.max(height, Math.abs(over));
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
        size,
        height: isOurs ? OUR_HEIGHT_METERS : height,
      };
    }),
  );
  const edgePoints = new Float32Array(buffer, lines.byteOffset, lines.length);
  const lineEnds = new Uint32Array(buffer, edgeEnds.byteOffset, edgeEnds.length);
  const drawPart = ({ mesh, transform: t }: CadModelHeader["parts"][number]) => {
    const own = meshes[mesh]!;
    const place = ([x, y, z]: Vector): Vector => [
      t[0]! * x + t[4]! * y + t[8]! * z + t[12]!,
      t[1]! * x + t[5]! * y + t[9]! * z + t[13]!,
      t[2]! * x + t[6]! * y + t[10]! * z + t[14]!,
    ];
    const chords: Array<Chord> = [];
    /** Chords by where their middle is, to find the sides of triangles that lie along them. */
    const byMiddle = new Map<string, Array<Chord>>();
    for (let edge = 0; edge < own.edges.count; edge += 1) {
      const first = edge === 0 ? 0 : lineEnds[own.edges.start + edge - 1]!;
      const line = Array.from({ length: lineEnds[own.edges.start + edge]! - first }, (_, at) =>
        vectorAt(edgePoints, own.edgePoints.start + (first + at) * 3),
      );
      const turns = line.map((point, at) =>
        at === 0 || at === line.length - 1 ? 0 : turnAt(line[at - 1]!, point, line[at + 1]!),
      );
      for (const [at, to] of line.slice(1).entries()) {
        const from = line[at]!;
        const turn = line.length === 2 ? null : Math.max(turns[at]!, turns[at + 1]!);
        const chord: Chord = { from, to, turn, beside: [] };
        chords.push(chord);
        if (isOurs) continue;
        for (const key of keysAround(middleOf([from, to]))) {
          const known = byMiddle.get(key);
          if (known === undefined) byMiddle.set(key, [chord]);
          else known.push(chord);
        }
      }
    }

    const surface = { places: [] as Array<number>, pieces: [] as Array<number> };
    const used = new Set<number>();
    for (let at = 0; at < own.indices.count; at += 3) {
      const vertices = [0, 1, 2].map((corner) => corners[own.indices.start + at + corner]!);
      const three = vertices.map((vertex) => vectorAt(points, own.positions.start + vertex * 3));
      const normalsHere = vertices.map((vertex) => normalAt(own.positions.start / 3 + vertex));
      let highest = 0;
      for (const [one, other] of SIDES) {
        const height = heightOver(
          three[one]!,
          three[other]!,
          normalsHere[one]!,
          normalsHere[other]!,
        );
        highest = Math.max(highest, Math.abs(height));
        const [here, there] = [three[one]!, three[other]!];
        for (const { from, to, beside } of byMiddle.get(keyOf(middleOf([here, there]))) ?? []) {
          // Other lines can cross in the middle.
          const apart = Math.min(distance(here, from), distance(here, to));
          if (apart > SAME_PLACE_METERS) continue;
          const normal = middleOf([normalsHere[one]!, normalsHere[other]!]);
          const size = Math.hypot(...normal);
          if (size > 0)
            beside.push({
              height,
              normal: normal.map((value) => value / size) as unknown as Vector,
            });
        }
      }
      // In the middle of a triangle the surface is at most a third higher than over its sides.
      const slack = isOurs ? OUR_HEIGHT_METERS : CURVE_MARGIN * (4 / 3) * highest;
      surface.pieces.push(...three.flatMap(place), slack);
      surface.places.push(...place(middleOf(three)), slack);
      for (const [corner, vertex] of vertices.entries()) {
        if (used.has(vertex)) continue;
        used.add(vertex);
        surface.places.push(...place(three[corner]!), 0);
      }
    }

    const edges = { places: [] as Array<number>, pieces: [] as Array<number> };
    for (const chord of chords) {
      const { slack, isOutline } = isOurs
        ? { slack: OUR_HEIGHT_METERS, isOutline: true }
        : readChord(chord);
      const [from, to] = [place(chord.from), place(chord.to)];
      const piece = [...from, ...to, ...to, slack];
      edges.pieces.push(...piece);
      edges.places.push(...from, 0, ...to, 0, ...middleOf([from, to]), slack);
      // Up to a round outline, the surface reaches over the straight sides of its triangles as the edge
      // does. Beside any other edge it goes on, and is drawn there too.
      if (isOutline) surface.pieces.push(...piece);
    }
    return { surface, edges };
  };
  return parts.map(({ isSolid, ...part }) => ({
    isSolid,
    drawn: once(() => drawPart(part)),
    faces: facesOf[part.mesh]!.map(({ middle: [x, y, z], ...face }) => ({
      ...face,
      middle: ([0, 1, 2] as const).map((row) => {
        const t = part.transform;
        return t[row]! * x + t[4 + row]! * y + t[8 + row]! * z + t[12 + row]!;
      }) as unknown as Vector,
    })),
  }));
};

/**
 * Gives each one it is called with an item of its own that fits, moving earlier ones to another where
 * that makes room. False when there is none. So neither the order nor rounding decides who gets one.
 */
const makePairing = <A>(items: ReadonlyArray<A>, fits: (item: A, one: A) => boolean) => {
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
  return (one: A) => place(one, new Set());
};

/** Whether two faces are as large and in the same place, as far as their meshes can tell. */
const isSameFace = (ours: Face, theirs: Face) => {
  // One mesh can have a triangle for a sliver where the other has none.
  const [tiny, sliver] = [AREA_SQUARE_METERS, 10 * AREA_SQUARE_METERS];
  if (theirs.area <= tiny) return ours.area <= sliver;
  if (ours.area === 0) return theirs.area <= sliver;
  return (
    Math.abs(ours.area - theirs.area) <= AREA_SQUARE_METERS + AREA_SHARE * theirs.area &&
    distance(ours.middle, theirs.middle) <=
      LENGTH_METERS + LENGTH_SHARE * theirs.size + ours.height + theirs.height
  );
};

const hasSameFaces = ({ faces: ours }: Part, { faces: theirs }: Part) =>
  ours.length === theirs.length && theirs.every(makePairing(ours, isSameFace));

/** A closed surface has the faces of a solid, and what is cut from it comes out differently. */
const isSameKind = (ours: Part, theirs: Part) =>
  ours.isSolid === undefined || theirs.isSolid === undefined || ours.isSolid === theirs.isSolid;

/** The square of how far a point is from the triangle that starts at `at` in `list`. */
const squaredDistance = (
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

/** Whether every place of one shape is on the other, as far as that one's pieces can tell. */
const liesOn = ({ places }: Pick<Drawn, "places">, { pieces }: Pick<Drawn, "pieces">) => {
  const count = pieces.length / 10;
  if (count === 0) return places.length === 0;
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
  const open: Array<number> = [];
  const find = (x: number, y: number, z: number, own: number) => {
    // The next place is mostly near the last one.
    if (isOn(last, x, y, z, own)) return true;
    open.length = 0;
    open.push(0);
    for (let node = open.pop(); node !== undefined; node = open.pop()) {
      if (
        x + own < nodes[node]! ||
        y + own < nodes[node + 1]! ||
        z + own < nodes[node + 2]! ||
        x - own > nodes[node + 3]! ||
        y - own > nodes[node + 4]! ||
        z - own > nodes[node + 5]!
      )
        continue;
      const [start, end, second] = [nodes[node + 6]!, nodes[node + 7]!, nodes[node + 8]!];
      if (second !== 0) {
        open.push(second, node + 9);
        continue;
      }
      for (let at = start; at < end; at += 1)
        if (isOn(order[at]!, x, y, z, own)) {
          last = order[at]!;
          return true;
        }
    }
    return false;
  };
  for (let at = 0; at < places.length; at += 4)
    if (!find(places[at]!, places[at + 1]!, places[at + 2]!, places[at + 3]!)) return false;
  return true;
};

/**
 * Faces can keep their size and middle and still be others, such as those of an oval that is turned.
 * But then some place of one surface, or of one's edges, is not on the other's.
 */
const hasSameSurface = (ours: Part, theirs: Part) => {
  const [one, other] = [ours.drawn(), theirs.drawn()];
  const isWithin = (inner: typeof one, outer: typeof one) =>
    liesOn(inner.edges, outer.edges) && liesOn(inner.surface, outer.surface);
  return isWithin(one, other) && isWithin(other, one);
};

/**
 * What tells the shape built here from Onshape's shape of the same features, or null when nothing
 * does. Every face that can be seen counts, by its size, its middle and where its surface is,
 * and so does whether a part is a solid. Null is a part without a shape.
 */
export const shapeDifference = (
  local: Uint8Array | null,
  onshape: Uint8Array | null,
): string | null => {
  const ours = local === null ? [] : measureModel(local, true);
  const theirs = onshape === null ? [] : measureModel(onshape, false);
  if (ours.length !== theirs.length) return `it has ${ours.length} parts, not ${theirs.length}`;
  const hasTwin = makePairing(ours, hasSameFaces);
  const different = theirs.filter((part) => !hasTwin(part));
  if (different.length > 0)
    return theirs.length === 1
      ? "a face has another size or place"
      : `${different.length} of ${theirs.length} parts have a face of another size or place`;
  const isLike = (one: Part, other: Part) => isSameKind(one, other) && hasSameFaces(one, other);
  if (!theirs.every(makePairing(ours, isLike)))
    return "a part is a surface in one and a solid in the other";
  const isSame = (one: Part, other: Part) => isLike(one, other) && hasSameSurface(one, other);
  return theirs.every(makePairing(ours, isSame)) ? null : "a face has another outline or bend";
};
