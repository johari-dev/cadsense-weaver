import type { CadPart } from "@t3tools/contracts";

import type { ShapeFile } from "../models/joinParts.ts";
import { farther } from "../models/meshMatching.ts";
import type { Vector } from "./shapeDifference.ts";

/** Two Onshape answers can have exactly the same triangles in a different order,
 * sometimes even in different mesh frames. Check in Part Studio coordinates. */
function placed(from: ShapeFile, { mesh, transform: t }: CadPart) {
  const own = from.header.meshes[mesh]!;
  const array = (name: Parameters<ShapeFile["bytesOf"]>[0]) =>
    new Uint8Array(from.bytesOf(name, own)).buffer;
  const vertices = (name: "positions" | "edgePoints") => {
    const values = new Float32Array(array(name));
    const result: Vector[] = [];
    for (let i = 0; i < values.length; i += 3) {
      const x = values[i]!,
        y = values[i + 1]!,
        z = values[i + 2]!;
      result.push([
        t[0]! * x + t[4]! * y + t[8]! * z + t[12]!,
        t[1]! * x + t[5]! * y + t[9]! * z + t[13]!,
        t[2]! * x + t[6]! * y + t[10]! * z + t[14]!,
      ]);
    }
    return result;
  };
  const points = vertices("positions"),
    edges = vertices("edgePoints");
  const indices = new Uint32Array(array("indices"));
  const faces = new Uint32Array(array("faceEnds")),
    ends = new Uint32Array(array("edgeEnds"));
  const face = (index: number) => {
    const triangles: Vector[][] = [];
    for (let i = faces[index - 1] ?? 0; i < faces[index]!; i += 3)
      triangles.push([points[indices[i]!]!, points[indices[i + 1]!]!, points[indices[i + 2]!]!]);
    return triangles;
  };
  const lines = () => {
    const segments: Vector[][] = [];
    for (let index = 0; index < ends.length; index++)
      for (let i = (ends[index - 1] ?? 0) + 1; i < ends[index]!; i++)
        segments.push([edges[i - 1]!, edges[i]!]);
    return segments;
  };
  return { face, lines };
}

// Allow for rounding of float32 vertices after placement. The projection only
// indexes candidates. Every corner must match, including the winding of a triangle.
const tolerance = 2e-6;
const projection = (piece: Vector[]) =>
  piece.reduce((sum, [x, y, z]) => sum + x + y * 0.7 + z * 0.4, 0);
const bucket = (value: number) => Math.floor(value / 1e-4);
function samePieces(here: Vector[][], there: Vector[][]) {
  if (here.length !== there.length) return false;
  const byPlace = new Map<number, Vector[][]>();
  for (const piece of there) {
    const key = bucket(projection(piece));
    const list = byPlace.get(key);
    if (list) list.push(piece);
    else byPlace.set(key, [piece]);
  }
  return here.every((piece) => {
    const at = projection(piece);
    if (!Number.isFinite(at)) return false;
    const middle = bucket(at);
    for (const key of [middle, middle - 1, middle + 1]) {
      const list = byPlace.get(key);
      if (!list) continue;
      const found = list.findIndex((other) =>
        other.some((_, start) =>
          piece.every((point, i) => !farther(point, other[(start + i) % piece.length]!, tolerance)),
        ),
      );
      if (found === -1) continue;
      list.splice(found, 1);
      return true;
    }
    return false;
  });
}

/** Positive shortcut only. Different splits still need the full surface comparison. */
export function sameTessellation(here: ShapeFile, one: CadPart, there: ShapeFile, two: CadPart) {
  if (
    !one.faceIds.length ||
    one.isSolid !== two.isSolid ||
    one.edgeIds.length !== two.edgeIds.length ||
    one.faceIds.length !== two.faceIds.length
  )
    return false;
  const at = new Map(two.faceIds.map((id, i) => [id, i]));
  if (at.size !== one.faceIds.length) return false;
  const a = placed(here, one),
    b = placed(there, two);
  const facesMatch = one.faceIds.every((id, i) => {
    const j = at.get(id);
    return j !== undefined && at.delete(id) && samePieces(a.face(i), b.face(j));
  });
  // Onshape does not always supply edge ids. Compare all the segments as a set.
  return facesMatch && samePieces(a.lines(), b.lines());
}
