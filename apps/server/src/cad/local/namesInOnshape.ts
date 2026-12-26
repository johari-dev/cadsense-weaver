import type { CadNamedFace } from "@t3tools/contracts";

import { isSameFace, measureModel } from "./shapeDifference.ts";

const facesOf = (file: Uint8Array, isOurs: boolean) =>
  measureModel(file, isOurs).flatMap(({ faces, faceIds }) =>
    faces.map((face, index) => ({ face, id: faceIds[index]! })),
  );

/**
 * The names of our faces for Onshape's own faces of the same part. Only for a part that `shapeDifference` found
 * to be the same: each face has a twin then, and one that fits alone, on both sides, has to be it. With
 * another in reach, as in a stack of plates, there is no name, because a wrong one is worse than none.
 */
export const namesInOnshape = (
  local: Uint8Array,
  onshape: Uint8Array,
  named: ReadonlyArray<CadNamedFace>,
): Array<CadNamedFace> => {
  if (named.length === 0) return [];
  const [ours, theirs] = [facesOf(local, true), facesOf(onshape, false)];
  return named.flatMap((name) => {
    const own = ours.find(({ id }) => id === name.faceId);
    if (own === undefined) return [];
    const [twin, ...more] = theirs.filter(({ face }) => isSameFace(own.face, face));
    if (twin === undefined || more.length > 0) return [];
    const isAlone = ours.every((one) => one === own || !isSameFace(one.face, twin.face));
    return isAlone ? [{ ...name, faceId: twin.id }] : [];
  });
};
