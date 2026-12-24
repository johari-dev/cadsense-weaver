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
/** Of an arc's height in its chord. Both meshes have a vertex at least every 20 degrees. */
const MAX_ARC_SHARE = 0.05;
/** So many distances are worked out at most, for one part against another. A second or so. */
const MAX_DISTANCES = 5e7;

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

/** A straight piece of an edge that may be round. */
interface Chord {
  readonly from: Vector;
  readonly to: Vector;
  /** Of the edge over it, as far as the turns at its ends tell. A short arc has only this one, and none. */
  readonly height: number;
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
/** Of an edge over its chord. It lies on both faces, so it is where both heights are right. */
const heightBeside = ({ from, to, beside }: Chord) => {
  let highest = 0;
  for (const [at, one] of beside.entries()) {
    highest = Math.max(highest, Math.abs(one.height));
    for (const other of beside.slice(at + 1)) {
      const together = dot(one.normal, other.normal);
      const apart = 1 - together * together;
      // Where they pass into each other, they say the same.
      if (apart < 1e-4) continue;
      const square = one.height ** 2 + other.height ** 2 - 2 * together * one.height * other.height;
      highest = Math.max(highest, Math.sqrt(Math.max(0, square) / apart));
    }
  }
  return Math.min(highest, MAX_ARC_SHARE * distance(from, to));
};
/** By how much a line changes its direction at `at`, in radians. */
const turnAt = (before: Vector, at: Vector, after: Vector) => {
  const [ax, ay, az] = [at[0] - before[0], at[1] - before[1], at[2] - before[2]];
  const [bx, by, bz] = [after[0] - at[0], after[1] - at[1], after[2] - at[2]];
  const across = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
  return Math.atan2(across, ax * bx + ay * by + az * bz);
};

/** Every face of every part where it stands in the Part Studio, from the bytes of a model file. */
const measureModel = (file: Uint8Array): ReadonlyArray<Part> => {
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
      return { area, middle: middle as unknown as Vector, size, height };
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
    const edges = { places: [] as Array<number>, pieces: [] as Array<number> };
    for (let edge = 0; edge < own.edges.count; edge += 1) {
      const first = edge === 0 ? 0 : lineEnds[own.edges.start + edge - 1]!;
      const line = Array.from({ length: lineEnds[own.edges.start + edge]! - first }, (_, at) =>
        vectorAt(edgePoints, own.edgePoints.start + (first + at) * 3),
      );
      const turns = line.map((point, at) =>
        at === 0 || at === line.length - 1 ? 0 : turnAt(line[at - 1]!, point, line[at + 1]!),
      );
      for (const [at, from] of line.entries()) {
        edges.places.push(...place(from), 0);
        const to = line[at + 1];
        if (to === undefined) continue;
        const turn = Math.max(turns[at]!, turns[at + 1]!);
        const height = (distance(from, to) / 2) * Math.tan(turn / 4);
        const chord: Chord = { from, to, height, beside: [] };
        chords.push(chord);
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
        const middle = middleOf([three[one]!, three[other]!]);
        for (const { beside } of byMiddle.get(keyOf(middle)) ?? [])
          beside.push({ height, normal: middleOf([normalsHere[one]!, normalsHere[other]!]) });
      }
      // In the middle of a triangle the surface is at most a third higher than over its sides.
      const slack = CURVE_MARGIN * (4 / 3) * highest;
      surface.pieces.push(...three.flatMap(place), slack);
      surface.places.push(...place(middleOf(three)), slack);
      for (const [corner, vertex] of vertices.entries()) {
        if (used.has(vertex)) continue;
        used.add(vertex);
        surface.places.push(...place(three[corner]!), 0);
      }
    }

    for (const chord of chords) {
      const slack = CURVE_MARGIN * Math.max(chord.height, heightBeside(chord));
      const [from, to] = [place(chord.from), place(chord.to)];
      edges.pieces.push(...from, ...to, ...to, slack);
      edges.places.push(...middleOf([from, to]), slack);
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
  // The box around each piece, as far as the true shape can be from it. Most places are outside most.
  const boxes = new Float64Array((pieces.length / 10) * 6);
  for (let piece = 0; piece * 10 < pieces.length; piece += 1)
    for (const axis of [0, 1, 2]) {
      const at = piece * 10 + axis;
      const reach = pieces[piece * 10 + 9]! + LENGTH_METERS;
      const [a, b, c] = [pieces[at]!, pieces[at + 3]!, pieces[at + 6]!];
      boxes[piece * 6 + axis] = Math.min(a, b, c) - reach;
      boxes[piece * 6 + 3 + axis] = Math.max(a, b, c) + reach;
    }
  const count = places.length / 4;
  // Of a huge part only every so many places, spread over all of its faces.
  const step = Math.ceil((count * (pieces.length / 10)) / MAX_DISTANCES) | 1;
  for (let place = 0; place < count; place += step) {
    const [x, y, z, own] = [0, 1, 2, 3].map((at) => places[place * 4 + at]!) as unknown as [
      ...Vector,
      number,
    ];
    let isOn = false;
    for (let at = 0; at < boxes.length && !isOn; at += 6) {
      if (
        x + own < boxes[at]! ||
        y + own < boxes[at + 1]! ||
        z + own < boxes[at + 2]! ||
        x - own > boxes[at + 3]! ||
        y - own > boxes[at + 4]! ||
        z - own > boxes[at + 5]!
      )
        continue;
      const piece = (at / 6) * 10;
      const reach = LENGTH_METERS + own + pieces[piece + 9]!;
      isOn = squaredDistance(pieces, piece, x, y, z) <= reach * reach;
    }
    if (!isOn) return false;
  }
  return true;
};

/**
 * Faces can keep their size and middle and still be others, such as those of an oval that is turned.
 * But then some place of one surface, or of one's edges, is not on the other's. Next to a round edge,
 * the surface reaches over the straight sides of its triangles, as far as the edge itself does.
 */
const hasSameSurface = (ours: Part, theirs: Part) => {
  const [one, other] = [ours.drawn(), theirs.drawn()];
  const isWithin = (inner: typeof one, outer: typeof one) =>
    liesOn(inner.edges, outer.edges) &&
    liesOn(inner.surface, { pieces: [...outer.surface.pieces, ...outer.edges.pieces] });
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
  const [ours, theirs] = [local, onshape].map((file) =>
    file === null ? [] : measureModel(file),
  ) as [ReadonlyArray<Part>, ReadonlyArray<Part>];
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
