import { add, dot, subtract } from "./cadCamera";
import { entityPoints, type CadGeometry, type CadHit } from "./cadGeometry";
import type { CadMeasurement, Vec3 } from "./cadViewerTypes";

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** A segment or a triangle. */
type Shape = readonly [Vec3, Vec3] | readonly [Vec3, Vec3, Vec3];
type Span = NonNullable<CadMeasurement["distance"]>;
type Shapes = ReturnType<typeof readShapes>;

export function measure(
  geometry: CadGeometry,
  hits: readonly [CadHit] | readonly [CadHit, CadHit],
): CadMeasurement {
  const [first, second] = hits.map(({ entity }) =>
    readShapes(entityPoints(geometry, entity), entity.kind === "edge"),
  );
  const single = second ? null : first!;
  const size = single && sizeOf(single);
  const [circle, other] = [first, second].map((shapes) =>
    shapes?.isEdge
      ? fitCircle(Array.from({ length: shapes.count + 1 }, (_, i) => shapes.point(i)))
      : null,
  );
  return {
    picks: hits.length === 1 ? [hits[0].pick] : [hits[0].pick, hits[1].pick],
    length: single?.isEdge ? size : null,
    radius: single ? (circle?.radius ?? null) : null,
    area: single && !single.isEdge ? size : null,
    distance: second ? shortest(first!, second) : null,
    centerDistance: circle && other ? Math.hypot(...subtract(circle.center, other.center)) : null,
  };
}

/** An edge's segments or a surface's triangles, read from their coordinates only when needed. */
function readShapes(coordinates: Float64Array, isEdge: boolean) {
  const point = (index: number): Vec3 => [
    coordinates[index * 3]!,
    coordinates[index * 3 + 1]!,
    coordinates[index * 3 + 2]!,
  ];
  const points = coordinates.length / 3;
  return {
    isEdge,
    coordinates,
    point,
    count: isEdge ? points - 1 : points / 3,
    shape: (index: number): Shape =>
      isEdge
        ? [point(index), point(index + 1)]
        : [point(index * 3), point(index * 3 + 1), point(index * 3 + 2)],
  };
}

/** Total length of segments, or area of triangles. */
function sizeOf({ count, shape }: Shapes) {
  let sum = 0;
  for (let index = 0; index < count; index++) {
    const [a, b, c] = shape(index);
    const side = subtract(b, a);
    sum += c ? Math.hypot(...cross(side, subtract(c, a))) / 2 : Math.hypot(...side);
  }
  return sum;
}

/** The circle every point lies on, if there is one. Few points fit a circle by chance, so they do not count. */
function fitCircle(points: ReadonlyArray<Vec3>): { center: Vec3; radius: number } | null {
  if (points.length < 5) return null;
  const a = points[0]!;
  const u = subtract(points[Math.floor(points.length / 3)]!, a);
  const v = subtract(points[Math.floor((points.length * 2) / 3)]!, a);
  const normal = cross(u, v);
  const size = dot(normal, normal);
  // Points in a line fit only a circle too large to matter.
  if (size < 1e-6 * dot(u, u) * dot(v, v)) return null;
  const center = add(
    add(a, cross(v, normal), dot(u, u) / (2 * size)),
    cross(u, normal),
    -dot(v, v) / (2 * size),
  );
  const radius = Math.hypot(...subtract(center, a));
  const tolerance = radius * 1e-3 + 1e-7;
  return points.every((point) => {
    const offset = subtract(point, center);
    return (
      Math.abs(Math.hypot(...offset) - radius) < tolerance &&
      Math.abs(dot(offset, normal)) / Math.sqrt(size) < tolerance
    );
  })
    ? { center, radius }
    : null;
}

/**
 * Boxes, as min then max, starting with one around each shape. Each level's box holds two of the
 * level below, up to one box around everything. Neighbors in the file are neighbors in space, so the boxes are tight.
 */
function boxTree({ count, shape }: Shapes): ReadonlyArray<Float64Array> {
  const include = (
    boxes: Float64Array,
    box: number,
    min: ArrayLike<number>,
    max: ArrayLike<number>,
  ) => {
    for (let axis = 0; axis < 3; axis++) {
      boxes[box * 6 + axis] = Math.min(boxes[box * 6 + axis]!, min[axis]!);
      boxes[box * 6 + axis + 3] = Math.max(boxes[box * 6 + axis + 3]!, max[axis]!);
    }
  };
  const empty = (length: number) =>
    new Float64Array(length * 6).map((_, i) => (i % 6 < 3 ? Infinity : -Infinity));
  let level = empty(count);
  for (let index = 0; index < count; index++)
    for (const corner of shape(index)) include(level, index, corner, corner);
  const levels = [level];
  while (level.length > 6) {
    const above = empty(Math.ceil(level.length / 12));
    for (let box = 0; box * 6 < level.length; box++)
      include(above, box >> 1, level.subarray(box * 6), level.subarray(box * 6 + 3));
    levels.push((level = above));
  }
  return levels;
}

/** The shortest line between two sets of shapes. */
function shortest(first: Shapes, second: Shapes): Span {
  const [a, b] = [boxTree(first), boxTree(second)];
  let best = span(first.point(0), second.point(0));

  const size = (boxes: Float64Array, box: number) =>
    Math.hypot(...[0, 1, 2].map((axis) => boxes[box * 6 + axis + 3]! - boxes[box * 6 + axis]!));
  /** Never more than the distance between what the two boxes hold. */
  const gap = (levelA: number, boxA: number, levelB: number, boxB: number) => {
    const [p, q] = [a[levelA]!, b[levelB]!];
    let sum = 0;
    for (let axis = 0; axis < 3; axis++) {
      const [i, j] = [boxA * 6 + axis, boxB * 6 + axis];
      sum += Math.max(0, p[i]! - q[j + 3]!, q[j]! - p[i + 3]!) ** 2;
    }
    return Math.sqrt(sum);
  };
  const visit = (levelA: number, boxA: number, levelB: number, boxB: number) => {
    if (levelA === 0 && levelB === 0) {
      if (separation(first, boxA, second, boxB) >= best.value) return;
      const found = shapeDistance(first.shape(boxA), second.shape(boxB));
      if (found.value < best.value) best = found;
      return;
    }
    // Open the larger box, and look in the nearer half first so the other can often be skipped.
    const openA = levelB === 0 || (levelA > 0 && size(a[levelA]!, boxA) >= size(b[levelB]!, boxB));
    const [level, box, tree] = openA ? [levelA, boxA, a] : [levelB, boxB, b];
    const halves = [box * 2, box * 2 + 1]
      .filter((half) => half * 6 < tree[level - 1]!.length)
      .map((half) => {
        const pair = openA
          ? ([levelA - 1, half, levelB, boxB] as const)
          : ([levelA, boxA, levelB - 1, half] as const);
        return { pair, least: gap(...pair) };
      })
      .sort((x, y) => x.least - y.least);
    for (const { pair, least } of halves) if (least < best.value) visit(...pair);
  };
  visit(a.length - 1, 0, b.length - 1, 0);
  return best;
}

/**
 * How far apart two shapes are along the line between their centers. Never more than their
 * distance, usually close to it, and much cheaper, so few pairs need the exact answer.
 */
function separation(a: Shapes, indexA: number, b: Shapes, indexB: number) {
  const [p, q] = [a.coordinates, b.coordinates];
  const [cornersA, cornersB] = [a.isEdge ? 2 : 3, b.isEdge ? 2 : 3];
  const startA = indexA * (a.isEdge ? 3 : 9);
  const startB = indexB * (b.isEdge ? 3 : 9);
  let x = 0;
  let y = 0;
  let z = 0;
  for (let at = startB; at < startB + cornersB * 3; at += 3) {
    x += q[at]! / cornersB;
    y += q[at + 1]! / cornersB;
    z += q[at + 2]! / cornersB;
  }
  for (let at = startA; at < startA + cornersA * 3; at += 3) {
    x -= p[at]! / cornersA;
    y -= p[at + 1]! / cornersA;
    z -= p[at + 2]! / cornersA;
  }
  const length = Math.hypot(x, y, z);
  if (length === 0) return 0;
  let farA = -Infinity;
  let nearB = Infinity;
  for (let at = startA; at < startA + cornersA * 3; at += 3)
    farA = Math.max(farA, p[at]! * x + p[at + 1]! * y + p[at + 2]! * z);
  for (let at = startB; at < startB + cornersB * 3; at += 3)
    nearB = Math.min(nearB, q[at]! * x + q[at + 1]! * y + q[at + 2]! * z);
  return (nearB - farA) / length;
}

const span = (from: Vec3, to: Vec3): Span => ({
  value: Math.hypot(...subtract(to, from)),
  from,
  to,
});
const flip = ({ value, from, to }: Span): Span => ({ value, from: to, to: from });

const sides = (shape: Shape): ReadonlyArray<readonly [Vec3, Vec3]> =>
  shape.length === 2
    ? [shape]
    : [
        [shape[0], shape[1]],
        [shape[1], shape[2]],
        [shape[2], shape[0]],
      ];

/** Two shapes are closest at a pair of sides, or at a corner of one over the inside of the other, or they cross. */
function shapeDistance(a: Shape, b: Shape): Span {
  const spans: Array<Span> = [];
  for (const [p, q] of sides(a)) for (const [r, s] of sides(b)) spans.push(segments(p, q, r, s));
  if (b.length === 3) {
    for (const corner of a) spans.push(...overTriangle(corner, b));
    for (const side of sides(a)) spans.push(...crossing(side, b));
  }
  if (a.length === 3) {
    for (const corner of b) spans.push(...overTriangle(corner, a).map(flip));
    for (const side of sides(b)) spans.push(...crossing(side, a));
  }
  return spans.reduce((least, next) => (next.value < least.value ? next : least));
}

/** The shortest line between two segments, after Ericson's Real-Time Collision Detection. */
function segments(p: Vec3, q: Vec3, r: Vec3, s: Vec3): Span {
  const [u, v, w] = [subtract(q, p), subtract(s, r), subtract(p, r)];
  const [uu, vv, uv, uw, vw] = [dot(u, u), dot(v, v), dot(u, v), dot(u, w), dot(v, w)];
  const spread = uu * vv - uv * uv;
  let along = spread > 1e-12 * uu * vv ? clamp((uv * vw - uw * vv) / spread) : 0;
  let across = vv > 0 ? (uv * along + vw) / vv : 0;
  if (across < 0 || across > 1) {
    across = clamp(across);
    along = uu > 0 ? clamp((uv * across - uw) / uu) : 0;
  }
  return span(add(p, u, along), add(r, v, across));
}

/** Whether a point in the triangle's plane is inside it. */
function inside(point: Vec3, [a, b, c]: readonly [Vec3, Vec3, Vec3], normal: Vec3) {
  return (
    dot(cross(subtract(b, a), subtract(point, a)), normal) >= 0 &&
    dot(cross(subtract(c, b), subtract(point, b)), normal) >= 0 &&
    dot(cross(subtract(a, c), subtract(point, c)), normal) >= 0
  );
}

function overTriangle(point: Vec3, triangle: readonly [Vec3, Vec3, Vec3]): Array<Span> {
  const normal = cross(subtract(triangle[1], triangle[0]), subtract(triangle[2], triangle[0]));
  const size = dot(normal, normal);
  if (size === 0) return [];
  const foot = add(point, normal, -dot(subtract(point, triangle[0]), normal) / size);
  return inside(foot, triangle, normal) ? [span(point, foot)] : [];
}

function crossing(
  [p, q]: readonly [Vec3, Vec3],
  triangle: readonly [Vec3, Vec3, Vec3],
): Array<Span> {
  const normal = cross(subtract(triangle[1], triangle[0]), subtract(triangle[2], triangle[0]));
  const [above, below] = [
    dot(subtract(p, triangle[0]), normal),
    dot(subtract(q, triangle[0]), normal),
  ];
  if (above * below >= 0) return [];
  const point = add(p, subtract(q, p), above / (above - below));
  return inside(point, triangle, normal) ? [span(point, point)] : [];
}
