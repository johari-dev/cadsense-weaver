import type { CadPart } from "@t3tools/contracts";
import { FsMap, FsTagged, type FsValue } from "@t3tools/featurescript";
import type { ShapeFile } from "../models/joinParts.ts";

const valueOf = (v: FsValue) => (v instanceof FsTagged ? v.value : v);
function vector(value: FsValue) {
  const raw = valueOf(value);
  if (!Array.isArray(raw) || raw.length !== 3) throw new Error("Expected three coordinates.");
  const [x, y, z] = raw.map(valueOf);
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isFinite(x + y + z)
  )
    throw new Error("Invalid coordinates.");
  return [x, y, z] as const;
}

type Body = { part: CadPart; from: ShapeFile };
// Mesh positions use metres. Do not infer a hit from a near-tangent
// tessellation, or from the empty space between disconnected shells.
// Synced files do not carry the tessellation level. Use a wider guard
// for separation than the 0.1 mm chord tolerance of a fine mesh.
const tolerance = 0.0005;
export function positionPicks(live: ReadonlyMap<string, Body>, doubtful: ReadonlySet<string>) {
  let remaining = 12_000_000;
  return (
    type: string,
    map: FsMap,
    ids: readonly string[],
    unsupported: (reason: string) => never,
  ) => {
    if (type !== "INTERSECTS_PLANE" && type !== "IN_FRONT_OF_PLANE") return undefined;
    const plane = valueOf(map.getField("plane"));
    if (!(plane instanceof FsMap)) return unsupported("Expected a plane.");
    const [x, y, z] = vector(plane.getField("origin"));
    const [a, b, c] = vector(plane.getField("normal"));
    if (Math.abs(Math.hypot(a, b, c) - 1) > 1e-8) return unsupported("Expected a plane normal.");
    return ids.filter((id) => {
      const body = live.get(id);
      if (!body || doubtful.has(id))
        return unsupported("The drawing lacks the position of a selected body.");
      const { from, part } = body;
      const t = part.transform;
      const mesh = from.header.meshes[part.mesh]!;
      remaining -= mesh.positions.count;
      if (remaining < 0)
        return unsupported("The selection is too large to resolve on the drawing.");
      const points = new Float32Array(new Uint8Array(from.bytesOf("positions", mesh)).buffer);
      const distances = new Float64Array(points.length / 3);
      const dot = (i: number) => a * t[i]! + b * t[i + 1]! + c * t[i + 2]!;
      const u = dot(0),
        v = dot(4),
        w = dot(8),
        d = dot(12) - a * x - b * y - c * z;
      let low = Infinity,
        high = -Infinity;
      for (let i = 0; i < points.length; i += 3) {
        const distance = u * points[i]! + v * points[i + 1]! + w * points[i + 2]! + d;
        distances[i / 3] = distance;
        low = Math.min(low, distance);
        high = Math.max(high, distance);
      }
      if (low > tolerance) return type === "IN_FRONT_OF_PLANE";
      if (high < -tolerance) return false;
      if (type === "IN_FRONT_OF_PLANE" && low < -tolerance) return false;
      if (low < -tolerance && high > tolerance) {
        const indices = new Uint32Array(new Uint8Array(from.bytesOf("indices", mesh)).buffer);
        for (let i = 0; i < indices.length; i += 3) {
          const p = distances[indices[i]!]!,
            q = distances[indices[i + 1]!]!,
            r = distances[indices[i + 2]!]!;
          if (Math.min(p, q, r) < -tolerance && Math.max(p, q, r) > tolerance) return true;
        }
      }
      return unsupported("The plane is too close to the surface of " + part.name + " to decide.");
    });
  };
}
