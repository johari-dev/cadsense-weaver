import { add, dot, subtract } from "./cadCamera";
import { entityPoints, type CadGeometry, type CadHit } from "./cadGeometry";
import type { CadMeasurement, Vec3 } from "./cadViewerTypes";

/** Shapes that share one bounding box while looking for the closest two. */
const CLUSTER = 16;

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** A segment or a triangle. */
type Shape = readonly [Vec3, Vec3] | readonly [Vec3, Vec3, Vec3];
type Span = NonNullable<CadMeasurement["distance"]>;

export function measure(
  geometry: CadGeometry,
  hits: readonly [CadHit] | readonly [CadHit, CadHit],
): CadMeasurement {
  const [first, second] = hits.map(({ entity }) => {
    const points = entityPoints(geometry, entity);
    const point = (index: number): Vec3 => [
      points[index * 3]!,
      points[index * 3 + 1]!,
      points[index * 3 + 2]!,
    ];
    const count = points.length / 3;
    const isEdge = entity.kind === "edge";
    const shapes = isEdge
      ? Array.from({ length: count - 1 }, (_, i): Shape => [point(i), point(i + 1)])
      : Array.from({ length: count / 3 }, (_, i): Shape => [
          point(i * 3),
          point(i * 3 + 1),
          point(i * 3 + 2),
        ]);
    return {
      isEdge,
      shapes,
      circle: isEdge ? fitCircle(Array.from({ length: count }, (_, i) => point(i))) : null,
    };
  });
  const single = second ? null : first!;
  return {
    picks: hits.length === 1 ? [hits[0].pick] : [hits[0].pick, hits[1].pick],
    length: single?.isEdge
      ? single.shapes.reduce((sum, [a, b]) => sum + Math.hypot(...subtract(b, a)), 0)
      : null,
    radius: single?.circle?.radius ?? null,
    area:
      single && !single.isEdge
        ? single.shapes.reduce(
            (sum, [a, b, c]) =>
              sum + (c ? Math.hypot(...cross(subtract(b, a), subtract(c, a))) / 2 : 0),
            0,
          )
        : null,
    distance: second ? shortest(first!.shapes, second.shapes) : null,
    centerDistance:
      first!.circle && second?.circle
        ? Math.hypot(...subtract(first!.circle.center, second.circle.center))
        : null,
  };
}

/** The circle every point lies on, if there is one. Few points fit a circle by chance, so they do not count. */
export function fitCircle(points: ReadonlyArray<Vec3>): { center: Vec3; radius: number } | null {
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

/** The shortest line between two sets of shapes. */
function shortest(first: ReadonlyArray<Shape>, second: ReadonlyArray<Shape>): Span {
  const cluster = (shapes: ReadonlyArray<Shape>) =>
    Array.from({ length: Math.ceil(shapes.length / CLUSTER) }, (_, i) => {
      const members = shapes.slice(i * CLUSTER, (i + 1) * CLUSTER);
      const points = members.flat();
      const side = (pick: (...values: Array<number>) => number): Vec3 => [
        pick(...points.map((p) => p[0])),
        pick(...points.map((p) => p[1])),
        pick(...points.map((p) => p[2])),
      ];
      return { members, min: side(Math.min), max: side(Math.max) };
    });
  const [a, b] = [cluster(first), cluster(second)];
  let best = span(first[0]![0], second[0]![0]);
  // The gap between two boxes can only be smaller than the distance between what they hold.
  const gap = (p: (typeof a)[number], q: (typeof a)[number]) =>
    Math.hypot(
      Math.max(0, p.min[0] - q.max[0], q.min[0] - p.max[0]),
      Math.max(0, p.min[1] - q.max[1], q.min[1] - p.max[1]),
      Math.max(0, p.min[2] - q.max[2], q.min[2] - p.max[2]),
    );
  for (const p of a)
    for (const q of b) {
      const sample = span(p.members[0]![0], q.members[0]![0]);
      if (sample.value < best.value) best = sample;
    }
  const pairs = a
    .flatMap((p) =>
      b.flatMap((q) => {
        const least = gap(p, q);
        return least < best.value ? [{ p, q, least }] : [];
      }),
    )
    .sort((x, y) => x.least - y.least);
  for (const { p, q, least } of pairs) {
    if (least >= best.value) break;
    for (const one of p.members)
      for (const other of q.members) {
        const found = shapeDistance(one, other);
        if (found.value < best.value) best = found;
      }
  }
  return best;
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
