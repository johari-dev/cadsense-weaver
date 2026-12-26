import type { Vec3 } from "./Sketch.ts";
import type { Oc } from "./occt.ts";

/**
 * Splines through points, the way Onshape runs them between the points: cubic with a continuous
 * second derivative, over the parameters [0, 1] spaced by the square root of each gap ("the server
 * uses centripetal knots", std/fitSpline.fs), with no curvature at an end that has no derivative
 * given, and smooth all the way round when closed. Checked against curves Onshape made: open and
 * closed, drawn in sketches and by features, all to the last digit recorded.
 */
export interface FitSpline {
  /** Without the first point repeated when it's closed. No two in a row are the same. */
  readonly points: readonly Vec3[];
  readonly closed: boolean;
  /** One per point, and where it's back at the start when closed. Centripetal unless given. */
  readonly parameters?: readonly number[] | undefined;
  /** By the point's index, with respect to the parameter. */
  readonly derivatives?: ReadonlyMap<number, Vec3> | undefined;
}

const minus = (a: Vec3, b: Vec3) => a.map((n, i) => n - b[i]!);

/** The parameters Onshape gives such points, and the one where it's back at the start when closed. */
export const centripetal = (points: readonly (readonly number[])[], closed: boolean): number[] => {
  const ends = [...points.slice(1), ...(closed ? [points[0]!] : [])];
  const steps = ends.map((end, i) =>
    Math.sqrt(Math.hypot(...end.map((n, k) => n - points[i]![k]!))),
  );
  const total = steps.reduce((sum, step) => sum + step, 0);
  let walked = 0;
  return [0, ...steps.map((step) => (walked += step) / total)];
};

/**
 * Solves `below[i] x[i-1] + on[i] x[i] + above[i] x[i+1] = right[i]`, whose diagonal outweighs the
 * rest, for each column of `right`.
 */
function tridiagonal(
  below: readonly number[],
  on: readonly number[],
  above: readonly number[],
  right: readonly (readonly number[])[],
): number[][] {
  const factor: number[] = [];
  const x: number[][] = [];
  for (const [i, row] of right.entries()) {
    const pivot = on[i]! - (i ? below[i]! * factor[i - 1]! : 0);
    factor.push(above[i]! / pivot);
    x.push(row.map((n, k) => (n - (i ? below[i]! * x[i - 1]![k]! : 0)) / pivot));
  }
  for (let i = x.length - 2; i >= 0; i--)
    x[i] = x[i]!.map((n, k) => n - factor[i]! * x[i + 1]![k]!);
  return x;
}

/** The derivative at the first and last point; at the point where it closes for a closed one. */
function endDerivatives(
  points: readonly Vec3[],
  t: readonly number[],
  closed: boolean,
  start: Vec3 | undefined,
  end: Vec3 | undefined,
): readonly [Vec3, Vec3] {
  const all = closed ? [...points, points[0]!] : points;
  const h = t.slice(1).map((at, i) => at - t[i]!);
  const slope = h.map((step, i) => minus(all[i + 1]!, all[i]!).map((n) => n / step));
  const last = all.length - 1;
  // Where two spans meet, both have one second derivative.
  const inner = (i: number, before: number) => ({
    below: h[i]!,
    on: 2 * (h[before]! + h[i]!),
    above: h[before]!,
    right: slope[i]!.map((n, k) => 3 * (h[before]! * n + h[i]! * slope[before]![k]!)),
  });
  const free = (k: number) => ({ on: 2, right: slope[k]!.map((n) => 3 * n) });
  const held = (derivative: Vec3) => ({ on: 1, right: [...derivative] });
  if (!closed) {
    const first = { below: 0, above: start ? 0 : 1, ...(start ? held(start) : free(0)) };
    const final = { below: end ? 0 : 1, above: 0, ...(end ? held(end) : free(last - 1)) };
    const rows = [first, ...points.slice(1, -1).map((_, i) => inner(i + 1, i)), final];
    const d = tridiagonal(
      rows.map((row) => row.below),
      rows.map((row) => row.on),
      rows.map((row) => row.above),
      rows.map((row) => row.right),
    );
    return [d[0] as unknown as Vec3, d[last] as unknown as Vec3];
  }
  // Round the loop: the inner points by the derivative where it closes, `rest + share * d`, which
  // the equation at that point then settles.
  const rows = points.slice(1).map((_, i) => inner(i + 1, i));
  const shares = rows.map(
    (row, i) => -((i === 0 ? row.below : 0) + (i === rows.length - 1 ? row.above : 0)),
  );
  const solved = tridiagonal(
    rows.map((row, i) => (i === 0 ? 0 : row.below)),
    rows.map((row) => row.on),
    rows.map((row, i) => (i === rows.length - 1 ? 0 : row.above)),
    rows.map((row, i) => [...row.right, shares[i]!]),
  );
  const seam = inner(0, last - 1);
  const [next, previous] = [solved[0]!, solved.at(-1)!];
  const weight = seam.on + seam.above * next[3]! + seam.below * previous[3]!;
  const d = seam.right.map(
    (n, k) => (n - seam.above * next[k]! - seam.below * previous[k]!) / weight,
  ) as unknown as Vec3;
  return [d, d];
}

/** The spline as a curve of the kernel, or null where that can't make it. */
export function fitSplineCurve(oc: Oc, spline: FitSpline) {
  const { points, closed, derivatives = new Map<number, Vec3>() } = spline;
  const parameters = spline.parameters ?? centripetal(points, closed);
  const last = points.length - 1;
  const known = new Map(derivatives);
  // With a derivative at an inner point too, how the ends run without one of theirs isn't known.
  const only = (...indices: number[]) => [...known.keys()].every((i) => indices.includes(i));
  if (closed ? only() : only(0, last)) {
    const [start, end] = endDerivatives(points, parameters, closed, known.get(0), known.get(last));
    known.set(0, start);
    if (!closed) known.set(last, end);
  }
  const array = new oc.NCollection_Array1_gp_Pnt(1, points.length);
  points.forEach((point, i) => array.SetValue(i + 1, new oc.gp_Pnt(...point)));
  const spaced = new oc.NCollection_Array1_double(1, parameters.length);
  parameters.forEach((t, i) => spaced.SetValue(i + 1, t));
  const tangents = new oc.NCollection_Array1_gp_Vec(1, points.length);
  const flags = new oc.NCollection_Array1_bool(1, points.length);
  for (const i of points.keys()) {
    tangents.SetValue(i + 1, new oc.gp_Vec(...(known.get(i) ?? [0, 0, 0])));
    flags.SetValue(i + 1, known.has(i));
  }
  const interpolate = new oc.GeomAPI_Interpolate(
    new oc.NCollection_HArray1_gp_Pnt(array),
    new oc.NCollection_HArray1_double(spaced),
    closed,
    1e-9,
  );
  interpolate.Load(tangents, new oc.NCollection_HArray1_bool(flags), false);
  interpolate.Perform();
  return interpolate.IsDone() ? interpolate.Curve() : null;
}
