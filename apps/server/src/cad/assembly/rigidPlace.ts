import type { CadPlace } from "@t3tools/contracts";

type Vector = readonly [x: number, y: number, z: number];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vector): Vector => {
  const length = Math.hypot(...a);
  return [a[0] / length, a[1] / length, a[2] / length];
};

/** About what is left of a rotation that was written with three digits. */
const TOLERANCE = 2e-3;
/** Meters. Millimeters taken for meters end up farther away than this. */
const REACH = 100;

/**
 * The place with its rotation made exact, so that small errors never add up. Null when it does more than turn
 * and move the part, such as mirror or stretch it, or has its numbers row by row.
 */
export function rigidPlace(place: CadPlace): CadPlace | null {
  const column = (at: number): Vector => [place[at]!, place[at + 1]!, place[at + 2]!];
  const [x, y, z, moved] = [column(0), column(4), column(8), column(12)];
  const near = (value: number, wanted: number) => Math.abs(value - wanted) <= TOLERANCE;
  const isRotation =
    [x, y, z].every((one) => near(dot(one, one), 1)) &&
    [dot(x, y), dot(y, z), dot(z, x)].every((one) => near(one, 0)) &&
    // Minus one for a mirror image.
    near(dot(cross(x, y), z), 1);
  const hasPlainEnd = [place[3], place[7], place[11], place[15]].every(
    (value, at) => value === (at === 3 ? 1 : 0),
  );
  if (!isRotation || !hasPlainEnd || Math.hypot(...moved) > REACH) return null;
  // Exact ones stay as they are, digit for digit.
  const isExact =
    [x, y, z].every((one) => Math.abs(dot(one, one) - 1) < 1e-14) &&
    [dot(x, y), dot(y, z), dot(z, x)].every((one) => Math.abs(one) < 1e-14);
  if (isExact) return place;
  const first = unit(x);
  const third = unit(cross(first, y));
  const second = cross(third, first);
  return [...first, 0, ...second, 0, ...third, 0, ...moved, 1];
}
