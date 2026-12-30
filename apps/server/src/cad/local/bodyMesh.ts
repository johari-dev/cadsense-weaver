import type { CadPart } from "@t3tools/contracts";
import type { ShapeFile } from "../models/joinParts.ts";

function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

type Point = readonly [number, number, number];
function point(p: Float32Array, index: number): Point {
  return [p[index * 3]!, p[index * 3 + 1]!, p[index * 3 + 2]!];
}
export function surface(from: ShapeFile, part: CadPart) {
  const mesh = from.header.meshes[part.mesh]!;
  check(
    mesh.indices.count <= 600000 && mesh.positions.count <= 900000,
    "This solid has too many triangles.",
  );
  const p = new Float32Array(new Uint8Array(from.bytesOf("positions", mesh)).buffer);
  const indices = new Uint32Array(new Uint8Array(from.bytesOf("indices", mesh)).buffer);
  const t = part.transform;
  check(
    p.length === mesh.positions.count &&
      indices.length === mesh.indices.count &&
      !(indices.length % 3) &&
      !(p.length % 3) &&
      indices.every((i) => 3 * i < p.length),
    "The saved mesh is incomplete.",
  );
  // Weld only identical source points across the seams between CAD faces.
  const known = new Map<string, number>();
  const ids: number[] = [];
  const points: number[] = [];
  for (let i = 0; i < p.length; i += 3) {
    const [x, y, z] = point(p, i / 3);
    const key = [x, y, z].join();
    let id = known.get(key);
    if (id === undefined) {
      id = points.length / 3;
      known.set(key, id);
      for (let j = 0; j < 3; j++)
        points.push(1000 * (x * t[j]! + y * t[j + 4]! + z * t[j + 8]! + t[j + 12]!));
    }
    ids.push(id);
  }
  check(
    points.every((n) => Math.abs(n) < 100000),
    "The part contains invalid coordinates.",
  );
  return { vertProperties: new Float64Array(points), triVerts: indices.map((i) => ids[i]!) };
}
