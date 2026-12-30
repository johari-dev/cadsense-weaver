import type { CadPart } from "@t3tools/contracts";
import { FsMap, FsTagged, type FsValue } from "@t3tools/featurescript";
import type { ShapeFile } from "../models/joinParts.ts";

import { squaredDistance } from "./shapeDifference.ts";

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
type Vector = readonly [number, number, number];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

// A solid contains a point when its oriented triangles wrap around it
// once. A cavity cancels the outer shell. A broken shell cannot decide.
function distanceToSolid(
  points: readonly Vector[],
  indices: Uint32Array,
  at: Vector,
  guard: number,
) {
  let nearest = Infinity,
    angle = 0;
  const relative = points.map(([x, y, z]): Vector => [x - at[0], y - at[1], z - at[2]]);
  const lengths = relative.map((p) => Math.hypot(...p));
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!,
      b = indices[i + 1]!,
      c = indices[i + 2]!;
    const u = relative[a]!,
      v = relative[b]!,
      w = relative[c]!;
    nearest = Math.min(nearest, squaredDistance([...u, ...v, ...w], 0, 0, 0, 0));
    if (nearest <= guard ** 2) return { distance: 0, boundary: true, depth: 0 };
    const x = lengths[a]!,
      y = lengths[b]!,
      z = lengths[c]!;
    angle +=
      2 *
      Math.atan2(dot(u, cross(v, w)), x * y * z + dot(u, v) * z + dot(v, w) * x + dot(w, u) * y);
  }
  const wraps = Math.abs(angle) / (4 * Math.PI);
  if (!Number.isFinite(nearest) || !(wraps < 0.01 || Math.abs(wraps - 1) < 0.01))
    throw new Error("The mesh does not establish which side the point is on.");
  const surface = Math.sqrt(nearest);
  return wraps > 0.5
    ? { distance: 0, boundary: false, depth: surface }
    : { distance: surface, boundary: false, depth: 0 };
}

// Project the mesh perpendicular to the line. A near miss is uncertain.
// For a hit require a point safely inside, excluding tangencies and seams.
function crosses(
  points: readonly Vector[],
  indices: Uint32Array,
  origin: Vector,
  direction: Vector,
  guard: number,
) {
  const d = cross(direction, Math.abs(direction[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0]);
  const length = Math.hypot(...d);
  const x: Vector = [d[0] / length, d[1] / length, d[2] / length],
    y = cross(direction, x);
  const flat = points.map((p): Vector => [
    dot(p, x) - dot(origin, x),
    dot(p, y) - dot(origin, y),
    0,
  ]);
  let nearest = Infinity;
  const hits: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!,
      b = indices[i + 1]!,
      c = indices[i + 2]!;
    const u = flat[a]!,
      v = flat[b]!,
      w = flat[c]!;
    nearest = Math.min(nearest, squaredDistance([...u, ...v, ...w], 0, 0, 0, 0));
    const l = cross(v, w)[2],
      m = cross(w, u)[2],
      n = cross(u, v)[2];
    const sum = l + m + n;
    if (!sum || l / sum < 0 || m / sum < 0 || n / sum < 0) continue;
    hits.push(
      (l * dot(points[a]!, direction) +
        m * dot(points[b]!, direction) +
        n * dot(points[c]!, direction)) /
        sum,
    );
  }
  if (nearest > guard ** 2) return false;
  hits.sort((a, b) => a - b);
  // A tube's widest interval can be air. Check the walls too, bounding
  // the number of whole-mesh containment tests on perforated parts.
  let attempts = 0;
  for (let i = 1; i < hits.length; i++) {
    const gap = hits[i]! - hits[i - 1]!;
    if (gap <= 2 * guard) continue;
    if (++attempts > 4) break;
    const t = hits[i - 1]! + gap / 2 - dot(origin, direction);
    const p: Vector = [
      origin[0] + t * direction[0],
      origin[1] + t * direction[1],
      origin[2] + t * direction[2],
    ];
    const result = distanceToSolid(points, indices, p, guard);
    if (!result.boundary && result.distance === 0) return true;
  }
  throw new Error("The line may only graze the mesh.");
}

export function positionPicks(
  live: ReadonlyMap<string, Body>,
  doubtful: ReadonlySet<string>,
  options?: { verifySurface: boolean },
) {
  let remaining = 12_000_000;
  return (
    type: string,
    map: FsMap,
    ids: readonly string[],
    unsupported: (reason: string) => never,
  ) => {
    if (
      [
        "FARTHEST_ALONG",
        "CLOSEST_TO",
        "CONTAINS_POINT",
        "INTERSECTS_BALL",
        "INTERSECTS_LINE",
      ].includes(type)
    ) {
      const line = valueOf(map.getField("line"));
      const along = type === "FARTHEST_ALONG";
      const direction = along
        ? vector(map.getField("direction"))
        : line instanceof FsMap
          ? vector(line.getField("direction"))
          : null;
      if (direction && Math.abs(Math.hypot(...direction) - 1) > 1e-8)
        return unsupported("Expected a unit direction.");
      const point = along
        ? null
        : vector(line instanceof FsMap ? line.getField("origin") : map.getField("point"));
      const radius = valueOf(map.getField("radius"));
      const ranks: { id: string; score: number; margin: number }[] = [];
      const selected = ids.filter((id) => {
        const body = live.get(id);
        if (!body || doubtful.has(id))
          return unsupported("The drawing lacks the position of a selected body.");
        const { from, part } = body;
        const mesh = from.header.meshes[part.mesh]!;
        // A long curved surface can deviate more on a coarse mesh.
        const { min, max } = mesh.bounds;
        const guard = Math.max(tolerance, 0.002 * Math.hypot(...max.map((v, i) => v - min[i]!)));
        if (!Number.isFinite(guard) || !mesh.indices.count)
          return unsupported("The body has no measurable surface.");
        remaining -= mesh.positions.count + mesh.indices.count;
        if (remaining < 0)
          return unsupported("The selection is too large to resolve on the drawing.");
        const raw = new Float32Array(new Uint8Array(from.bytesOf("positions", mesh)).buffer);
        const t = part.transform;
        const points: Vector[] = [];
        let farthest = -Infinity;
        for (let i = 0; i < raw.length; i += 3) {
          const coord = (row: number) =>
            t[row]! * raw[i]! +
            t[row + 4]! * raw[i + 1]! +
            t[row + 8]! * raw[i + 2]! +
            t[row + 12]!;
          const p: Vector = [coord(0), coord(1), coord(2)];
          if (direction && along) farthest = Math.max(farthest, dot(p, direction));
          else points.push(p);
        }
        if (!point) {
          if (!Number.isFinite(farthest)) return unsupported("The body has no extreme point.");
          ranks.push({ id, score: farthest, margin: guard });
          return false;
        }
        const indices = new Uint32Array(new Uint8Array(from.bytesOf("indices", mesh)).buffer);
        if (direction) return crosses(points, indices, point, direction, guard);
        const { distance, boundary, depth } = distanceToSolid(points, indices, point, guard);
        const margin = boundary ? 2 * guard : guard;
        if (type === "CLOSEST_TO") {
          // A coarse mesh can understate the depth on a curved face and
          // overstate the gap to a neighbor. Require twice the depth plus
          // both margins for saved picks, still ranking solids to catch overlaps.
          ranks.push({
            id,
            score: -distance,
            margin: options?.verifySurface ? margin + 2 * depth : margin,
          });
          return false;
        }
        if (type === "CONTAINS_POINT" && !boundary) return distance === 0;
        if (
          type === "INTERSECTS_BALL" &&
          typeof radius === "number" &&
          radius >= 0 &&
          Number.isFinite(radius)
        ) {
          if (distance + margin < radius) return true;
          if (distance - margin > radius) return false;
        }
        return unsupported(
          "The point is too close to the selection boundary of " + part.name + ".",
        );
      });
      if (!ranks.length) return selected;
      const [best, ...others] = ranks.sort((a, b) => b.score - a.score);
      if (!best || others.some((next) => best.score - next.score <= best.margin + next.margin))
        return unsupported("Two bodies are too close to distinguish on the drawing.");
      return [best.id];
    }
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
