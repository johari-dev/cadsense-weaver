import earcut from "earcut";

import { add, cross, dot, subtract } from "./cadCamera";
import type { CadHintVolume, Vec3 } from "./cadViewerTypes";

/** Where the outline turns by more than about 25 degrees, a line runs along the side of the volume. */
const CORNER = 0.9;

/** The parts of a volume that do not depend on the camera. */
export interface CadHintShape {
  readonly effect: CadHintVolume["effect"];
  /** Three corners per triangle, counterclockwise from outside. */
  readonly triangles: ReadonlyArray<Vec3>;
  readonly loops: CadHintVolume["loops"];
  readonly along: Vec3;
  readonly center: Vec3;
}

/** Twice the area inside a loop, as a vector across its plane. */
const areaOf = (loop: ReadonlyArray<Vec3>) =>
  loop.reduce<Vec3>(
    (sum, point, i) => add(sum, cross(point, loop[(i + 1) % loop.length]!)),
    [0, 0, 0],
  );

export function shapeHint({ effect, loops: given, along }: CadHintVolume): CadHintShape {
  // Seen from where it is moved to, the outline goes counterclockwise and the holes clockwise, which
  // makes every side face out of the volume.
  const loops = given.map((loop, i) =>
    dot(areaOf(loop), along) > 0 === (i === 0) ? loop : loop.toReversed(),
  );
  const base = loops.flat();
  const center = base.reduce<Vec3>((sum, point) => add(sum, point, 1 / base.length), [0, 0, 0]);
  const holes = loops.slice(1).map((_, i) => loops.slice(0, i + 1).flat().length);
  // Flat coordinates along two directions across the base's normal.
  const normal = areaOf(loops[0]!);
  const across = subtract(loops[0]![1]!, loops[0]![0]!);
  const up = cross(normal, across);
  const [wide, tall] = [Math.hypot(...across), Math.hypot(...up)];
  const flat = base.flatMap((point) => {
    const offset = subtract(point, center);
    return [dot(offset, across) / wide, dot(offset, up) / tall];
  });
  const triangles: Array<Vec3> = [];
  const lid = earcut(flat, holes);
  for (let i = 0; i < lid.length; i += 3) {
    const corners = [base[lid[i]!]!, base[lid[i + 1]!]!, base[lid[i + 2]!]!];
    if (dot(areaOf(corners), along) < 0) corners.reverse();
    triangles.push(...corners.map((point) => add(point, along)), ...corners.toReversed());
  }
  for (const loop of loops)
    for (const [i, from] of loop.entries()) {
      const to = loop[(i + 1) % loop.length]!;
      triangles.push(from, to, add(to, along), from, add(to, along), add(from, along));
    }
  return { effect, triangles, loops, along, center: add(center, along, 0.5) };
}

/**
 * The outlines of a volume as seen from `eye`: both ends, its corners, and the sides of what is round.
 * Eight numbers per segment: two points, and how far along its line each of them is, for dashes.
 */
export function outlineHint({ loops, along }: CadHintShape, eye: Vec3): Array<number> {
  const segments: Array<number> = [];
  const line = (points: ReadonlyArray<Vec3>) => {
    let travelled = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const [from, to] = [points[i]!, points[i + 1]!];
      const next = travelled + Math.hypot(...subtract(to, from));
      segments.push(...from, ...to, travelled, next);
      travelled = next;
    }
  };
  for (const loop of loops) {
    const closed = [...loop, loop[0]!];
    line(closed);
    line(closed.map((point) => add(point, along)));
    const steps = loop.map((point, i) => subtract(closed[i + 1]!, point));
    const facesEye = steps.map((step, i) => dot(cross(step, along), subtract(eye, loop[i]!)) > 0);
    for (const [i, point] of loop.entries()) {
      const before = (i + loop.length - 1) % loop.length;
      const [a, b] = [steps[before]!, steps[i]!];
      const isCorner = dot(a, b) < CORNER * Math.hypot(...a) * Math.hypot(...b);
      if (isCorner || facesEye[before] !== facesEye[i]) line([point, add(point, along)]);
    }
  }
  return segments;
}
