import type { CadNamedFace } from "@t3tools/contracts";

import { isSameFace, measureModel, type Part, type Vector } from "./shapeDifference.ts";

/** Both meshes have the corners of a flat face right on it. The thinnest sheet is ten times thicker. */
const ON_PLANE_METERS = 1e-5;

interface Placed {
  readonly id: string;
  readonly face: Part["faces"][number];
  readonly corners: ReadonlyArray<Vector>;
}
const facesOf = (file: Uint8Array, isOurs: boolean) =>
  measureModel(file, isOurs).flatMap((part): Array<Placed> => {
    const { pieces, faceOf } = part.drawn().surface;
    const corners = part.faces.map((): Array<Vector> => []);
    for (const [piece, face] of faceOf.entries())
      for (const at of [0, 3, 6]) {
        const from = piece * 10 + at;
        corners[face]!.push([pieces[from]!, pieces[from + 1]!, pieces[from + 2]!]);
      }
    return part.faces.map((face, index) => ({
      id: part.faceIds[index]!,
      face,
      corners: corners[index]!,
    }));
  });

const minus = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
/** Whether all of these corners are on the plane of the largest triangle that starts the list. */
const areOnPlaneOf = (corners: ReadonlyArray<Vector>, others: ReadonlyArray<Vector>) => {
  let normal: Vector = [0, 0, 0];
  for (let at = 0; at < corners.length; at += 3) {
    const next = cross(
      minus(corners[at + 1]!, corners[at]!),
      minus(corners[at + 2]!, corners[at]!),
    );
    if (Math.hypot(...next) > Math.hypot(...normal)) normal = next;
  }
  const length = Math.hypot(...normal);
  const [origin] = corners;
  return (
    origin !== undefined &&
    length > 0 &&
    others.every((corner) => {
      const [x, y, z] = minus(corner, origin);
      const off = (x * normal[0] + y * normal[1] + z * normal[2]) / length;
      return Math.abs(off) < ON_PLANE_METERS;
    })
  );
};

/**
 * The names of our faces for Onshape's own faces of the same part. Only for a part that was found to be the
 * same, and only where one face alone fits, on both sides: a name for the wrong face is worse than none.
 */
export const namesInOnshape = (
  local: Uint8Array,
  onshape: Uint8Array,
  named: ReadonlyArray<CadNamedFace>,
): Array<CadNamedFace> => {
  if (named.length === 0) return [];
  const [ours, theirs] = [facesOf(local, true), facesOf(onshape, false)];
  const isTwin = (one: Placed, other: Placed) =>
    isSameFace(one.face, other.face) &&
    areOnPlaneOf(one.corners, [...one.corners, ...other.corners]);
  return named.flatMap((name) => {
    const own = ours.find(({ id }) => id === name.faceId);
    if (own === undefined) return [];
    const [twin, ...more] = theirs.filter((one) => isTwin(own, one));
    if (twin === undefined || more.length > 0) return [];
    const isShared = ours.some((one) => one !== own && isTwin(one, twin));
    return isShared ? [] : [{ ...name, faceId: twin.id }];
  });
};
