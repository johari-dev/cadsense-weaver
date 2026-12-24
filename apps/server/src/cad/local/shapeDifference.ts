import type { CadModelHeader } from "@t3tools/contracts";

/** Both shapes are meshes, which stray from the true surface: by this much, */
const LENGTH_METERS = 1e-4;
/** and on a large face by this share of its size, because Onshape's coarser meshes do. */
const LENGTH_SHARE = 0.002;
/** Flat sides cut the corners of a round face, by less than this share of its area. */
const AREA_SHARE = 0.02;
/** 0.01 square millimeters. A smaller face may get no triangles, and then has no place. */
const AREA_SQUARE_METERS = 1e-8;

type Vector = readonly [number, number, number];
interface Face {
  /** Zero for a face too small for its mesh to have a triangle. */
  readonly area: number;
  readonly middle: Vector;
  /** From one corner of its box to the other. */
  readonly size: number;
}
interface Part {
  readonly faces: ReadonlyArray<Face>;
  /** Undefined when the file does not say, as those from before it did. */
  readonly isSolid: boolean | undefined;
}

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
  const { positions, indices, faceEnds } = sections;
  const points = new Float32Array(buffer, positions.byteOffset, positions.length);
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
  return parts.map(({ mesh, transform: t, isSolid }) => ({
    isSolid,
    faces: facesOf[mesh]!.map(({ area, size, middle: [x, y, z] }) => ({
      area,
      size,
      middle: ([0, 1, 2] as const).map(
        (row) => t[row]! * x + t[4 + row]! * y + t[8 + row]! * z + t[12 + row]!,
      ) as unknown as Vector,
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
const isSamePart = (ours: Part, theirs: Part) =>
  (ours.isSolid === undefined || theirs.isSolid === undefined || ours.isSolid === theirs.isSolid) &&
  hasSameFaces(ours, theirs);

/**
 * What tells the shape built here from Onshape's shape of the same features, or null when nothing
 * does. Every face that can be seen counts, by its size and its middle, and so does whether a
 * part is a solid. Null is a part without a shape.
 */
export const shapeDifference = (
  local: Uint8Array | null,
  onshape: Uint8Array | null,
): string | null => {
  const [ours, theirs] = [local, onshape].map((file) =>
    file === null ? [] : measureModel(file),
  ) as [ReadonlyArray<Part>, ReadonlyArray<Part>];
  if (ours.length !== theirs.length) return `it has ${ours.length} parts, not ${theirs.length}`;
  if (theirs.every(makePairing(ours, isSamePart))) return null;
  const hasTwin = makePairing(ours, hasSameFaces);
  const different = theirs.filter((part) => !hasTwin(part));
  if (different.length === 0) return "a part is a surface in one and a solid in the other";
  return theirs.length === 1
    ? "a face has another size or place"
    : `${different.length} of ${theirs.length} parts have a face of another size or place`;
};
