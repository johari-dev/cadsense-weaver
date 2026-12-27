import type { CadPlace } from "@t3tools/contracts";
import { combined } from "@t3tools/shared/cadAssembly";

import { rigidPlace } from "../assembly/rigidPlace.ts";
import { add, cross, dot, length, scale, type Vector } from "./vectors.ts";

/** A pick on a part, in assembly coordinates. Existing connectors can also tell how it is turned. */
export interface MateSeat {
  readonly at: ReadonlyArray<number>;
  readonly z: ReadonlyArray<number>;
  readonly x?: ReadonlyArray<number>;
}

export type MateFit = {
  readonly flip?: boolean;
  /** Signed distance along the stationary end's Z, in meters. For slides this is the initial position. */
  readonly offset?: number;
} & (
  | {
      readonly kind: "fastened";
      readonly pair?: { readonly from: ReadonlyArray<number>; readonly to: ReadonlyArray<number> };
    }
  | { readonly kind: "revolute" }
  | { readonly kind: "slider"; readonly range?: readonly [number, number] }
);

const isVector = (v: ReadonlyArray<number>): v is Vector =>
  v.length === 3 && v.every(Number.isFinite);
const unit = (v: Vector) => scale(v, 1 / length(v));
const seatOf = ({ at, z, x }: MateSeat) => {
  if (!isVector(at) || !isVector(z) || Math.abs(length(z) - 1) > 1e-5) return null;
  if (x && (!isVector(x) || Math.abs(length(x) - 1) > 1e-5 || Math.abs(dot(x, z)) > 1e-5))
    return null;
  return { at, z: unit(z), x };
};
const basis = (z: Vector, along: Vector) => {
  const y = unit(cross(z, along));
  return [cross(y, z), y, z] as const;
};

/** A single moving end. The caller decides whether any other constraint allows this pose. */
export function matePose(current: CadPlace, moving: MateSeat, fixed: MateSeat, fit: MateFit) {
  const original = rigidPlace(current);
  const from = seatOf(moving);
  const to = seatOf(fixed);
  const offset = fit.offset ?? 0;
  if (!original || !from || !to || !Number.isFinite(offset)) return null;
  if (fit.kind === "slider" && fit.range) {
    const [min, max] = fit.range;
    if (
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      min >= max ||
      offset < min ||
      offset > max
    )
      return null;
  }
  const z = scale(to.z, fit.flip ? 1 : -1);
  // Keep the common perpendicular still for the shortest turn. Near a half turn the last
  // digits of a mesh normal would choose the twist, so use a stable axis in both planes.
  const shared = cross(from.z, z);
  const along =
    length(shared) > 1e-8 && dot(from.z, z) > -1 + 1e-8
      ? shared
      : (from.x ?? (Math.abs(from.z[0]) < 0.9 ? ([1, 0, 0] as const) : ([0, 1, 0] as const)));
  let x = along;
  let nextX = along;
  let assumedTurn = false;
  if (fit.kind === "fastened" && fit.pair) {
    const pair = fit.pair;
    if (!isVector(pair.from) || !isVector(pair.to)) return null;
    x = add(pair.from, from.at, -1);
    nextX = add(pair.to, to.at, -1);
    // Two holes set one turn only if the pitch agrees and both lines are in the mating planes.
    const tolerance = 1e-6;
    if (
      length(x) <= tolerance ||
      length(nextX) <= tolerance ||
      Math.abs(length(x) - length(nextX)) > tolerance ||
      Math.abs(dot(x, from.z)) > tolerance ||
      Math.abs(dot(nextX, z)) > tolerance
    )
      return null;
  } else if (fit.kind !== "revolute" && from.x && to.x) {
    x = from.x;
    nextX = to.x;
  } else {
    assumedTurn = fit.kind !== "revolute";
  }
  const a = basis(from.z, x);
  const b = basis(z, nextX);
  // Rotate by B times the transpose of A, then put the rotated pick on its destination.
  const turn = (v: Vector) =>
    add(add(scale(b[0], dot(v, a[0])), b[1], dot(v, a[1])), b[2], dot(v, a[2]));
  const destination = add(to.at, to.z, offset);
  const shift = add(destination, turn(from.at), -1);
  const rotation = [...turn([1, 0, 0]), 0, ...turn([0, 1, 0]), 0, ...turn([0, 0, 1]), 0];
  const delta = [...rotation, ...shift, 1];
  const place = rigidPlace(combined(delta, original));
  if (!place) return null;
  const cosine = (rotation[0]! + rotation[5]! + rotation[10]! - 1) / 2;
  return {
    place,
    delta,
    assumedTurn,
    meters: length(add(destination, from.at, -1)),
    radians: Math.acos(Math.max(-1, Math.min(1, cosine))),
    free: ({ fastened: "none", revolute: "turn", slider: "slide" } as const)[fit.kind],
  };
}
