import type { CadPart } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

import type { readMesh } from "../models/readModelHeader.ts";

type Mesh = Effect.Success<ReturnType<typeof readMesh>>;
type Vector = readonly [number, number, number];
type Ring = { readonly at: Vector; readonly z: Vector; readonly radius: number };

/** Index in this drawing's face or edge list only. A new shape needs a new match. */
export type MateTarget = { readonly index: number; readonly at: Vector; readonly z: Vector } & (
  | { readonly kind: "hole" | "shaft" | "rim"; readonly radius: number }
  | { readonly kind: "flat"; readonly area: number }
);

const point = (a: Float32Array, i: number): Vector => [a[i * 3]!, a[i * 3 + 1]!, a[i * 3 + 2]!];
const add = (a: Vector, b: Vector, k = 1): Vector => [
  a[0] + k * b[0],
  a[1] + k * b[1],
  a[2] + k * b[2],
];
const scale = (a: Vector, k: number): Vector => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (v: Vector) => Math.hypot(...v);
const normal = ({ normals }: Mesh, i: number): Vector =>
  scale([normals[i * 4]!, normals[i * 4 + 1]!, normals[i * 4 + 2]!], 1 / 32767);

/** Onshape repeats points where segments meet. Require a closed edge going once around its circle. */
function circle(points: Float32Array, start: number, end: number): Ring | null {
  if (end - start < 9) return null;
  const a = point(points, start);
  if (length(add(point(points, end - 1), a, -1)) > 1e-7) return null;
  const u = add(point(points, start + Math.floor((end - start) / 3)), a, -1);
  const v = add(point(points, start + Math.floor((2 * (end - start)) / 3)), a, -1);
  const n = cross(u, v);
  const size = dot(n, n);
  if (!(size > 1e-6 * dot(u, u) * dot(v, v))) return null;
  const at = add(add(a, cross(v, n), dot(u, u) / (2 * size)), cross(u, n), -dot(v, v) / (2 * size));
  const z = scale(n, 1 / Math.sqrt(size));
  let prior = add(a, at, -1);
  const radius = length(prior);
  const tolerance = 1e-7 + radius * 1e-4;
  if (!(radius > 100 * tolerance)) return null;
  let turn = 0;
  for (let i = start + 1; i < end; i++) {
    const offset = add(point(points, i), at, -1);
    if (Math.abs(length(offset) - radius) > tolerance || Math.abs(dot(offset, z)) > tolerance)
      return null;
    const angle = Math.atan2(dot(cross(prior, offset), z), dot(prior, offset));
    if (angle < -1e-5 || angle > Math.PI / 4 + 1e-4) return null;
    turn += angle;
    prior = offset;
  }
  return Math.abs(turn - 2 * Math.PI) < 1e-3 ? { at, z, radius } : null;
}

interface Face {
  readonly start: number;
  readonly end: number;
}

/** A plane needs both constant normals and points on that plane. Its area centroid can lie in a hole. */
function plane(mesh: Mesh, { start, end }: Face) {
  const { indices, positions } = mesh;
  const first = indices[start]!;
  const origin = point(positions, first);
  const n = normal(mesh, first);
  if (Math.abs(length(n) - 1) > 1e-4) return null;
  const z = scale(n, 1 / length(n));
  let sum: Vector = [0, 0, 0];
  let area = 0;
  for (let i = start; i < end; i += 3) {
    for (let j = i; j < i + 3; j++) {
      const vertex = indices[j]!;
      const offset = add(point(positions, vertex), origin, -1);
      if (
        length(add(normal(mesh, vertex), z, -1)) > 1e-4 ||
        Math.abs(dot(offset, z)) > 1e-7 + length(offset) * 5e-5
      )
        return null;
    }
    const a = point(positions, indices[i]!);
    const b = point(positions, indices[i + 1]!);
    const c = point(positions, indices[i + 2]!);
    const weight = length(cross(add(b, a, -1), add(c, a, -1))) / 2;
    sum = add(sum, add(add(a, b), c), weight / 3);
    area += weight;
  }
  return area > 0 ? { at: scale(sum, 1 / area), z, area } : null;
}

/**
 * The edge and face can have different tessellations. A cylindrical wall must meet this ring, have
 * the same radius throughout, and point radially in or out. Its depth tells which end this is.
 */
function wall(
  mesh: Mesh,
  { start, end }: Face,
  { at, z, radius }: Ring,
  budget: { points: number },
) {
  const tolerance = 2e-7 + radius * 1e-4;
  let near = Infinity;
  let far = -Infinity;
  let sign = 0;
  for (let i = start; i < end; i++) {
    if (--budget.points < 0) return null;
    const vertex = mesh.indices[i]!;
    const delta = add(point(mesh.positions, vertex), at, -1);
    const depth = dot(delta, z);
    const radial = add(delta, z, -depth);
    const n = normal(mesh, vertex);
    if (i === start) sign = Math.sign(dot(radial, n));
    if (!sign || length(add(radial, n, -sign * radius)) > tolerance) return null;
    near = Math.min(near, depth);
    far = Math.max(far, depth);
  }
  if (!(far - near > 2 * tolerance)) return null;
  const kind = sign < 0 ? "hole" : "shaft";
  if (Math.abs(near) <= tolerance) return { kind, z: scale(z, -1) } as const;
  if (Math.abs(far) <= tolerance) return { kind, z } as const;
  return null;
}

/** Suggestions in assembly coordinates, in meters. An unclassified rim has an axis but no known outside. */
export function mateTargets(mesh: Mesh, part: CadPart): ReadonlyArray<MateTarget> {
  const m = part.transform;
  const turn = ([x, y, z]: Vector): Vector => [
    x * m[0]! + y * m[4]! + z * m[8]!,
    x * m[1]! + y * m[5]! + z * m[9]!,
    x * m[2]! + y * m[6]! + z * m[10]!,
  ];
  const place = (at: Vector) => add(turn(at), [m[12]!, m[13]!, m[14]!]);
  const curved: Face[] = [];
  const flats = part.faceIds.flatMap((id, index) => {
    const face = { start: mesh.faceEnds[index - 1] ?? 0, end: mesh.faceEnds[index]! };
    if (
      face.end <= face.start ||
      face.end > mesh.indices.length ||
      (face.end - face.start) % 3 !== 0
    )
      return [];
    const flat = plane(mesh, face);
    if (!flat) {
      curved.push(face);
      return [];
    }
    return id
      ? [{ kind: "flat", index, at: place(flat.at), z: turn(flat.z), area: flat.area } as const]
      : [];
  });
  // Bound work on e.g. a perforated sheet. Without proof, leave the ring unnamed.
  const budget = { points: 2_000_000 };
  const rims = part.edgeIds.flatMap((id, index): MateTarget[] => {
    const start = mesh.edgeEnds[index - 1] ?? 0;
    const end = mesh.edgeEnds[index]!;
    if (!id || end * 3 > mesh.edgePoints.length) return [];
    const ring = circle(mesh.edgePoints, start, end);
    if (!ring) return [];
    let found: ReturnType<typeof wall> = null;
    // A surface has no material side, so its normal cannot identify a bore.
    for (const face of part.isSolid === false ? [] : curved) {
      const match = wall(mesh, face, ring, budget);
      if (budget.points < 0) {
        found = null;
        break;
      }
      if (!match) continue;
      if (found && (found.kind !== match.kind || dot(found.z, match.z) < 0)) {
        found = null;
        break;
      }
      found = match;
    }
    return [
      {
        kind: found?.kind ?? "rim",
        index,
        at: place(ring.at),
        z: turn(found?.z ?? ring.z),
        radius: ring.radius,
      },
    ];
  });
  return [...rims, ...flats.sort((a, b) => b.area - a.area)];
}
