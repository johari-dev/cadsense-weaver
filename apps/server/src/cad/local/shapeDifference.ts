import type { CadModelHeader } from "@t3tools/contracts";

/** Both shapes are meshes, which stray from the true surface: by this much, */
const LENGTH_METERS = 1e-4;
/** and on a large face by this share of its size, because Onshape's coarser meshes do. */
const LENGTH_SHARE = 0.002;
/** Flat sides cut the corners of a round face, by less than this share of its area. */
const AREA_SHARE = 0.02;
/** 0.01 square millimeters. A smaller face may get no triangles, and then has no place. */
const AREA_SQUARE_METERS = 1e-8;

/** Of the height of an arc over a side of a triangle. Between the sides, the surface can be higher. */
const BULGE_SHARE = 2;
/** Along each side of a part, to find the triangles near a point. */
const MAX_BOXES = 32;

type Vector = readonly [number, number, number];
interface Face {
  /** Zero for a face too small for its mesh to have a triangle. */
  readonly area: number;
  readonly middle: Vector;
  /** From one corner of its box to the other. */
  readonly size: number;
}
/** A part's triangles where it stands in the Part Studio. */
interface Surface {
  /** Every vertex, as x, y and z. They are on the true surface, however coarse the mesh is. */
  readonly points: Float64Array;
  /** Nine numbers per triangle: its three corners. */
  readonly triangles: Float64Array;
  /** Per triangle, how far from it the true surface may be. */
  readonly slack: Float64Array;
}
interface Part {
  readonly faces: ReadonlyArray<Face>;
  /** Only worked out for a part whose faces are the same. */
  readonly surface: () => Surface;
  /** Undefined when the file does not say, as those from before it did. */
  readonly isSolid: boolean | undefined;
}

const once = <A>(make: () => A) => {
  let made: { readonly value: A } | undefined;
  return () => (made ??= { value: make() }).value;
};
const distance = (a: Vector, b: Vector) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Every face of every part where it stands in the Part Studio, from the bytes of a model file. */
const measureModel = (file: Uint8Array): ReadonlyArray<Part> => {
  const start = 8 + new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const { meshes, parts, sections } = JSON.parse(
    new TextDecoder().decode(file.subarray(8, start)),
  ) as CadModelHeader;
  // A copy with a buffer of its own. A file read by Node is often a view into a shared one, and so is
  // its `slice`.
  const { buffer } = new Uint8Array(file.subarray(start));
  const { positions, normals, indices, faceEnds } = sections;
  const points = new Float32Array(buffer, positions.byteOffset, positions.length);
  const directions = new Int16Array(buffer, normals.byteOffset, normals.length);
  const corners = new Uint32Array(buffer, indices.byteOffset, indices.length);
  const ends = new Uint32Array(buffer, faceEnds.byteOffset, faceEnds.length);

  const facesOf = meshes.map((mesh) =>
    Array.from({ length: mesh.faces.count }, (_, face): Face => {
      const at = (corner: number, axis: 0 | 1 | 2) =>
        points[mesh.positions.start + corners[mesh.indices.start + corner]! * 3 + axis]!;
      let area = 0;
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
        for (const axis of [0, 1, 2] as const) {
          const values = [at(corner, axis), at(corner + 1, axis), at(corner + 2, axis)] as const;
          sum[axis] += (piece * (values[0] + values[1] + values[2])) / 3;
          min[axis] = Math.min(min[axis], ...values);
          max[axis] = Math.max(max[axis], ...values);
        }
      }
      const middle = sum.map((value) => (area === 0 ? 0 : value / area));
      const size = area === 0 ? 0 : distance(min, max);
      return { area, middle: middle as unknown as Vector, size };
    }),
  );
  /** How much the surface turns between two vertices of a mesh, in radians. */
  const turnBetween = (one: number, other: number) => {
    const [ax, ay, az] = [directions[one]!, directions[one + 1]!, directions[one + 2]!];
    const [bx, by, bz] = [directions[other]!, directions[other + 1]!, directions[other + 2]!];
    const across = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    return Math.atan2(across, ax * bx + ay * by + az * bz);
  };
  const surfaceOf = ({ mesh, transform: t }: CadModelHeader["parts"][number]): Surface => {
    const { positions: own, indices: used } = meshes[mesh]!;
    const placed = new Float64Array(own.count);
    for (let at = 0; at < own.count; at += 3) {
      const [x, y, z] = [0, 1, 2].map(
        (axis) => points[own.start + at + axis]!,
      ) as unknown as Vector;
      for (const row of [0, 1, 2] as const)
        placed[at + row] = t[row]! * x + t[4 + row]! * y + t[8 + row]! * z + t[12 + row]!;
    }
    const count = used.count / 3;
    const triangles = new Float64Array(count * 9);
    const slack = new Float64Array(count);
    const firstNormal = (own.start / 3) * 4;
    for (let triangle = 0; triangle < count; triangle += 1) {
      const [a, b, c] = [0, 1, 2].map(
        (corner) => corners[used.start + triangle * 3 + corner]!,
      ) as unknown as Vector;
      for (const [corner, vertex] of [a, b, c].entries())
        triangles.set(placed.subarray(vertex * 3, vertex * 3 + 3), triangle * 9 + corner * 3);
      let [longest, bulge] = [0, 0];
      for (const [from, to] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        const length = Math.hypot(
          placed[from * 3]! - placed[to * 3]!,
          placed[from * 3 + 1]! - placed[to * 3 + 1]!,
          placed[from * 3 + 2]! - placed[to * 3 + 2]!,
        );
        const turn = turnBetween(firstNormal + from * 4, firstNormal + to * 4);
        longest = Math.max(longest, length);
        // The height of an arc over its chord.
        bulge = Math.max(bulge, (length / 2) * Math.tan(turn / 4));
      }
      slack[triangle] = LENGTH_METERS + LENGTH_SHARE * longest + BULGE_SHARE * bulge;
    }
    return { points: placed, triangles, slack };
  };
  return parts.map(({ isSolid, ...part }) => ({
    isSolid,
    surface: once(() => surfaceOf(part)),
    faces: facesOf[part.mesh]!.map(({ area, size, middle: [x, y, z] }) => ({
      area,
      size,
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
    distance(ours.middle, theirs.middle) <= LENGTH_METERS + LENGTH_SHARE * theirs.size
  );
};

const hasSameFaces = ({ faces: ours }: Part, { faces: theirs }: Part) =>
  ours.length === theirs.length && theirs.every(makePairing(ours, isSameFace));

/** A closed surface has the faces of a solid, and what is cut from it comes out differently. */
const isSameKind = (ours: Part, theirs: Part) =>
  ours.isSolid === undefined || theirs.isSolid === undefined || ours.isSolid === theirs.isSolid;

/** The square of how far a point is from the triangle that starts at `at` in `list`. */
const squaredDistance = (list: Float64Array, at: number, x: number, y: number, z: number) => {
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

/** Whether every point of one surface is on the other, as far as that one's triangles can tell. */
const liesOn = ({ points }: Surface, { triangles, slack }: Surface) => {
  // Only the triangles near a point can be under it, so they are kept by the boxes they reach into.
  const [low, high] = [
    [Infinity, Infinity, Infinity],
    [-Infinity, -Infinity, -Infinity],
  ];
  for (let at = 0; at < triangles.length; at += 1) {
    low[at % 3] = Math.min(low[at % 3]!, triangles[at]!);
    high[at % 3] = Math.max(high[at % 3]!, triangles[at]!);
  }
  const extent = Math.max(...[0, 1, 2].map((axis) => high[axis]! - low[axis]!));
  const perSide = Math.min(MAX_BOXES, Math.max(1, Math.ceil(Math.cbrt(slack.length))));
  // One more on each side, because a surface may be a little outside its own triangles.
  const [box, side] = [extent / perSide || 1, perSide + 2];
  const place = (value: number, axis: number) =>
    Math.min(side - 1, Math.max(0, Math.floor((value - low[axis]!) / box) + 1));
  const boxes = new Map<number, Array<number>>();
  for (let triangle = 0; triangle < slack.length; triangle += 1) {
    const [from, to] = [Math.min, Math.max].map((pick, isUpper) =>
      [0, 1, 2].map((axis) => {
        const at = triangle * 9 + axis;
        const edge = pick(triangles[at]!, triangles[at + 3]!, triangles[at + 6]!);
        return place(edge + (isUpper ? slack[triangle]! : -slack[triangle]!), axis);
      }),
    ) as unknown as [Vector, Vector];
    for (let x = from[0]; x <= to[0]; x += 1)
      for (let y = from[1]; y <= to[1]; y += 1)
        for (let z = from[2]; z <= to[2]; z += 1) {
          const key = (x * side + y) * side + z;
          const inBox = boxes.get(key);
          if (inBox === undefined) boxes.set(key, [triangle]);
          else inBox.push(triangle);
        }
  }
  for (let at = 0; at < points.length; at += 3) {
    const [x, y, z] = [points[at]!, points[at + 1]!, points[at + 2]!];
    const near = boxes.get((place(x, 0) * side + place(y, 1)) * side + place(z, 2)) ?? [];
    if (!near.some((one) => squaredDistance(triangles, one * 9, x, y, z) <= slack[one]! ** 2))
      return false;
  }
  return true;
};

/**
 * Faces can keep their size and middle and still be others, such as those of an oval that is turned.
 * But then some point of one surface is not on the other.
 */
const hasSameSurface = (ours: Part, theirs: Part) =>
  liesOn(theirs.surface(), ours.surface()) && liesOn(ours.surface(), theirs.surface());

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
