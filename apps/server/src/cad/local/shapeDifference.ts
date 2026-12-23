import type { CadModelHeader } from "@t3tools/contracts";

/** Both shapes are meshes, which stray from the true surface: by this much, */
const LENGTH_METERS = 2e-4;
/** and on a large part by this share of its size, because Onshape's coarser meshes do. */
const LENGTH_SHARE = 0.002;
/** Flat sides cut the corners of a round face, by less than this share of its area. */
const AREA_SHARE = 0.02;
/** 0.01 square millimeters. A smaller face may get no triangles, and then has no place. */
const AREA_SQUARE_METERS = 1e-8;

type Vector = readonly [number, number, number];
interface Face {
  readonly area: number;
  readonly middle: Vector;
}
interface Part {
  readonly faces: ReadonlyArray<Face>;
  readonly size: number;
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
      const first = face === 0 ? 0 : ends[mesh.faces.start + face - 1]!;
      for (let corner = first; corner < ends[mesh.faces.start + face]!; corner += 3) {
        const side = (to: 1 | 2, axis: 0 | 1 | 2) => at(corner + to, axis) - at(corner, axis);
        const [ax, ay, az] = [side(1, 0), side(1, 1), side(1, 2)];
        const [bx, by, bz] = [side(2, 0), side(2, 1), side(2, 2)];
        const piece = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
        area += piece;
        for (const axis of [0, 1, 2] as const)
          sum[axis] +=
            (piece * (at(corner, axis) + at(corner + 1, axis) + at(corner + 2, axis))) / 3;
      }
      const middle = sum.map((value) => (area === 0 ? 0 : value / area));
      return { area, middle: middle as unknown as Vector };
    }),
  );
  return parts.map(({ mesh, transform: t }) => {
    const { min, max } = meshes[mesh]!.bounds;
    return {
      size: distance(min, max),
      faces: facesOf[mesh]!.map(({ area, middle: [x, y, z] }) => ({
        area,
        middle: ([0, 1, 2] as const).map(
          (row) => t[row]! * x + t[4 + row]! * y + t[8 + row]! * z + t[12 + row]!,
        ) as unknown as Vector,
      })),
    };
  });
};

/** Whether each face of one part has a face of the other that is as large and in the same place. */
const isSamePart = (ours: Part, theirs: Part) => {
  if (ours.faces.length !== theirs.faces.length) return false;
  const length = LENGTH_METERS + LENGTH_SHARE * theirs.size;
  const left = new Set(ours.faces);
  const isFound = theirs.faces.every((face) => {
    if (face.area <= AREA_SQUARE_METERS) return true;
    const area = AREA_SQUARE_METERS + AREA_SHARE * face.area;
    for (const other of left)
      if (Math.abs(other.area - face.area) <= area && distance(other.middle, face.middle) <= length)
        return left.delete(other);
    return false;
  });
  return isFound && [...left].every(({ area }) => area <= 2 * AREA_SQUARE_METERS);
};

/**
 * What tells the shape built here from Onshape's shape of the same features, or null when nothing
 * does. Every face that can be seen counts, by its size and its middle. Null is a part without a shape.
 */
export const shapeDifference = (
  local: Uint8Array | null,
  onshape: Uint8Array | null,
): string | null => {
  const [ours, theirs] = [local, onshape].map((file) =>
    file === null ? [] : measureModel(file),
  ) as [ReadonlyArray<Part>, ReadonlyArray<Part>];
  if (ours.length !== theirs.length) return `it has ${ours.length} parts, not ${theirs.length}`;
  const left = new Set(ours);
  const different = theirs.filter((part) => {
    for (const other of left) if (isSamePart(other, part)) return !left.delete(other);
    return true;
  });
  if (different.length === 0) return null;
  return theirs.length === 1
    ? "a face has another size or place"
    : `${different.length} of ${theirs.length} parts have a face of another size or place`;
};
