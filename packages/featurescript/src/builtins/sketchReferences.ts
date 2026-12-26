import type { Entity } from "../geometry/Model.ts";
import { curveKind, subShapes, surfaceKind, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { SketchEntity, SketchPlane, Vec2, Vec3 } from "../geometry/Sketch.ts";
import { coneOf } from "./edges.ts";

/**
 * Geometry outside a sketch that its constraints refer to, as the sketch's plane sees it. A
 * reference is dropped straight onto the plane, except a pierced edge and a cut face, which are
 * where they cross it. The solver holds what comes back still.
 */

const ZERO_LENGTH = 1e-8;
const ZERO_ANGLE = 1e-9;
type Drawn =
  | { readonly kind: "point"; readonly position: Vec2 }
  | { readonly kind: "line"; readonly start: Vec2; readonly end: Vec2 }
  | { readonly kind: "circle"; readonly center: Vec2; readonly radius: number };

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const along = (p: Vec3, d: Vec3, t: number): Vec3 => [
  p[0] + t * d[0],
  p[1] + t * d[1],
  p[2] + t * d[2],
];
const apart = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

const flat = (plane: SketchPlane, p: Vec3): Vec2 => {
  const from = minus(p, plane.origin);
  return [dot(from, plane.x), dot(from, cross(plane.normal, plane.x))];
};
const height = (plane: SketchPlane, p: Vec3) => dot(minus(p, plane.origin), plane.normal);

const vertexPoint = (oc: Oc, entity: Entity) =>
  xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(entity.shape)));

/** A line through two points of the plane, or the point when they're one. */
const lineOrPoint = (start: Vec2, end: Vec2): Drawn =>
  apart(start, end) < ZERO_LENGTH
    ? { kind: "point", position: start }
    : { kind: "line", start, end };

/** `entity` dropped straight onto the plane, or null when that isn't a point, line or circle. */
export function projected(oc: Oc, plane: SketchPlane, entity: Entity): Drawn | null {
  if (entity.type === "VERTEX")
    return { kind: "point", position: flat(plane, vertexPoint(oc, entity)) };
  if (entity.type === "EDGE") {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
    const kind = curveKind(curve);
    if (kind === "Line")
      return lineOrPoint(
        flat(plane, xyz(curve.Value(curve.FirstParameter()))),
        flat(plane, xyz(curve.Value(curve.LastParameter()))),
      );
    if (kind !== "Circle") return null;
    const circle = curve.Circle();
    const axis = xyz(circle.Axis().Direction());
    const center = flat(plane, xyz(circle.Location()));
    if (Math.hypot(...cross(axis, plane.normal)) < ZERO_ANGLE)
      return { kind: "circle", center, radius: circle.Radius() };
    if (Math.abs(dot(axis, plane.normal)) > ZERO_ANGLE) return null;
    // Edge-on it's a straight line, as far as the arc reaches either way along it.
    const run = cross(axis, plane.normal);
    const middle = xyz(circle.Location());
    const [x, y] = [xyz(circle.XAxis().Direction()), xyz(circle.YAxis().Direction())];
    const widest = Math.atan2(dot(y, run), dot(x, run));
    const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
    const turns = [first, last];
    for (let k = Math.ceil((first - widest) / Math.PI); widest + k * Math.PI < last; k++)
      turns.push(widest + k * Math.PI);
    const reached = turns.map((t) => dot(minus(xyz(curve.Value(t)), middle), run));
    return lineOrPoint(
      flat(plane, along(middle, run, Math.min(...reached))),
      flat(plane, along(middle, run, Math.max(...reached))),
    );
  }
  return entity.type === "FACE" ? edgeOn(oc, plane, entity) : null;
}

/** An edge as pieces of one polynomial (or conic) each: where they meet, and their degree. */
function piecesOf(oc: Oc, edge: Shape) {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
  const kind = curveKind(curve);
  const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
  const spline = kind === "BSplineCurve" ? curve.BSpline() : null;
  const degree =
    kind === "Line"
      ? 1
      : kind === "Circle" || kind === "Ellipse"
        ? 2
        : spline
          ? spline.Degree()
          : kind === "BezierCurve"
            ? curve.Bezier().Degree()
            : null;
  if (degree === null) return null;
  const knots = spline
    ? Array.from({ length: spline.NbKnots() }, (_, i) => spline.Knot(i + 1)).filter(
        (knot) => knot > first && knot < last,
      )
    : [];
  return { edge, degree, first, last, knots, at: (t: number) => xyz(curve.Value(t)) };
}

/**
 * Whether a sketch's curve, given as its edge, lies all along `entity` dropped straight onto the plane,
 * and nowhere past its ends; the curve may be only part of it. Both are cut where a piece of either
 * ends. Two pieces of degree d that aren't one curve meet in at most d^2 places (Bezout), so one more
 * than that is looked at along each, on the curve and on the edge. False where that can't be told, such
 * as on an edge that crosses or retraces itself as the sketch sees it.
 */
export function follows(
  oc: Oc,
  plane: SketchPlane,
  drawn: Shape,
  entity: Entity,
  within: number,
): boolean {
  const [own, other] = [piecesOf(oc, drawn), piecesOf(oc, entity.shape)];
  if (!own || !other) return false;
  const reach = 1 + Math.max(...[other.at(other.first), own.at(own.first)].flat().map(Math.abs));
  /** Where the line through `p`, square to the sketch, comes nearest to a curve, if it's near enough. */
  const seenOn = ({ edge, first, last, at }: typeof own, p: Vec3): number | null => {
    const [from, to] = [-10 * reach, 10 * reach].map(
      (t) => new oc.gp_Pnt(...along(p, plane.normal, t)),
    );
    const nearest = new oc.BRepExtrema_DistShapeShape();
    nearest.LoadS1(new oc.BRepBuilderAPI_MakeEdge(from!, to!).Edge());
    nearest.LoadS2(edge);
    nearest.Perform(new oc.Message_ProgressRange());
    if (!nearest.IsDone() || nearest.NbSolution() === 0 || nearest.Value() > within) return null;
    if (String(nearest.SupportOnShape2(1).ShapeType()) === "TopAbs_EDGE")
      return nearest.ParOnEdgeS2(1).t;
    const [toFirst, toLast] = [first, last].map((t) => apart(flat(plane, at(t)), flat(plane, p)));
    return toFirst! <= toLast! ? first : last;
  };
  const isClosed = ({ at, first, last }: typeof own) =>
    Math.hypot(...minus(at(first), at(last))) <= within;
  const [loops, turns] = [isClosed(own), isClosed(other)];
  if (loops && !turns) return false;

  const marks = [own.first, (own.first + own.last) / 2, own.last, ...own.knots].map((t) =>
    seenOn(other, own.at(t)),
  );
  const seen = marks.filter((mark) => mark !== null);
  if (seen.length < marks.length) return false;
  const [start, middle, end] = seen as [number, number, number];
  // How far along the outside edge from where the curve starts, the way the curve goes.
  const turn = other.last - other.first;
  const ahead = (t: number) => (turns ? (((t - start) % turn) + turn) % turn : t - start);
  const isAhead = turns
    ? loops || ahead(middle) <= ahead(end)
    : (middle - start) * (end - start) >= 0;
  const length = loops ? turn : isAhead || !turns ? Math.abs(ahead(end)) : turn - ahead(end);
  const way = turns ? (isAhead ? 1 : -1) : Math.sign(end - start);
  const gone = (t: number) => (turns && way < 0 ? (turn - ahead(t)) % turn : way * ahead(t));
  if (gone(middle) > length) return false;
  // Both ends in one place on the edge, or as good as: then it isn't known which way round.
  if (length < 1e-6 * turn) return false;
  const looks = Math.max(own.degree, other.degree) ** 2 + 1;
  /** Places inside each piece between `cuts`, in order. */
  const between = (cuts: readonly number[], size: number) => {
    const sorted = cuts.toSorted((a, b) => a - b);
    return sorted.slice(1).flatMap((to, i) => {
      const from = sorted[i]!;
      return to - from < 1e-9 * size
        ? []
        : Array.from({ length: looks }, (_, k) => from + ((to - from) * (k + 0.5)) / looks);
    });
  };
  const outside = [...other.knots, other.first].filter((t) => gone(t) > 0 && gone(t) < length);
  const outsideOnOwn = outside.map((t) => seenOn(own, other.at(t)));
  if (outsideOnOwn.some((t) => t === null)) return false;

  // Along the curve, the edge is always there, and the way along it only goes on.
  let reached = 0;
  const cutsOfOwn = [own.first, own.last, ...own.knots, ...outsideOnOwn.filter((t) => t !== null)];
  for (const t of between(cutsOfOwn, own.last - own.first)) {
    const there = seenOn(other, own.at(t));
    if (there === null || gone(there) <= reached || gone(there) >= length) return false;
    reached = gone(there);
  }
  // Along the edge, the curve is always there.
  const cutsOfOther = [0, length, ...[...seen, ...outside].map(gone)].filter(
    (at) => at >= 0 && at <= length,
  );
  return between(cutsOfOther, turn).every((far) => {
    const t = start + way * far;
    const wrapped = turns ? other.first + ((((t - other.first) % turn) + turn) % turn) : t;
    return seenOn(own, other.at(wrapped)) !== null;
  });
}

/** A plane or cylinder square to the sketch, which the sketch sees as a line or circle. */
function edgeOn(oc: Oc, plane: SketchPlane, entity: Entity): Drawn | null {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(entity.shape), true);
  const kind = surfaceKind(surface);
  if (kind === "Plane") {
    const normal = xyz(surface.Plane().Axis().Direction());
    if (Math.abs(dot(normal, plane.normal)) > ZERO_ANGLE) return null;
    return cutByPlane(plane, xyz(surface.Plane().Location()), normal);
  }
  if (kind !== "Cylinder") return null;
  const cylinder = surface.Cylinder();
  const axis = xyz(cylinder.Axis().Direction());
  if (Math.hypot(...cross(axis, plane.normal)) > ZERO_ANGLE) return null;
  return {
    kind: "circle",
    center: flat(plane, xyz(cylinder.Location())),
    radius: cylinder.Radius(),
  };
}

/** The line where the plane through `at` with unit `normal` crosses the sketch's; null if parallel. */
function cutByPlane(plane: SketchPlane, at: Vec3, normal: Vec3): Drawn | null {
  const direction = cross(plane.normal, normal);
  const size = Math.hypot(...direction);
  if (size < ZERO_ANGLE) return null;
  const unit: Vec3 = [direction[0] / size, direction[1] / size, direction[2] / size];
  // The point of the line nearest the sketch's origin.
  const inward = cross(unit, plane.normal);
  const point = along(
    plane.origin,
    inward,
    dot(minus(at, plane.origin), normal) / dot(inward, normal),
  );
  return { kind: "line", start: flat(plane, point), end: flat(plane, along(point, unit, 1)) };
}

/** Where a face crosses the sketch's plane, for the face kinds that cross it in a line or circle. */
export function sections(oc: Oc, plane: SketchPlane, entity: Entity): Drawn[] | null {
  if (entity.type !== "FACE") return null;
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(entity.shape), true);
  const kind = surfaceKind(surface);
  if (kind === "Plane") {
    const line = cutByPlane(
      plane,
      xyz(surface.Plane().Location()),
      xyz(surface.Plane().Axis().Direction()),
    );
    return line && [line];
  }
  if (kind !== "Cylinder" && kind !== "Cone") return null;
  // A point on the axis, the axis, and the radius there and how fast it grows along it.
  const round = (() => {
    if (kind === "Cylinder") {
      const cylinder = surface.Cylinder();
      const axis = xyz(cylinder.Axis().Direction());
      return { at: xyz(cylinder.Location()), axis, radius: cylinder.Radius(), slope: 0 };
    }
    const cone = coneOf(oc, entity.shape);
    return { at: cone.apex, axis: cone.z, radius: 0, slope: Math.tan(cone.halfAngle) };
  })();
  // Square to a cylinder's axis: a circle.
  if (kind === "Cylinder" && Math.hypot(...cross(round.axis, plane.normal)) < ZERO_ANGLE)
    return [{ kind: "circle", center: flat(plane, round.at), radius: round.radius }];
  // Holding the axis: the ruling on either side of it.
  if (
    Math.abs(dot(round.axis, plane.normal)) > ZERO_ANGLE ||
    Math.abs(height(plane, round.at)) > ZERO_LENGTH
  )
    return null;
  const side = cross(plane.normal, round.axis);
  return [1, -1].map((sign) => ({
    kind: "line" as const,
    start: flat(plane, along(round.at, side, sign * round.radius)),
    end: flat(
      plane,
      along(along(round.at, round.axis, 1), side, sign * (round.radius + round.slope)),
    ),
  }));
}

/** The points where an edge crosses the sketch's plane, for lines and circles; else null. */
export function piercings(oc: Oc, plane: SketchPlane, entity: Entity): Vec2[] | null {
  if (entity.type === "VERTEX") return [flat(plane, vertexPoint(oc, entity))];
  if (entity.type !== "EDGE") return null;
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
  const kind = curveKind(curve);
  if (kind === "Line") {
    const at = xyz(curve.Value(curve.FirstParameter()));
    const end = xyz(curve.Value(curve.LastParameter()));
    const length = Math.hypot(...minus(end, at));
    const direction = minus(end, at).map((c) => c / length) as unknown as Vec3;
    const rate = dot(direction, plane.normal);
    if (Math.abs(rate) < ZERO_ANGLE) return null;
    return [flat(plane, along(at, direction, -height(plane, at) / rate))];
  }
  if (kind !== "Circle") return null;
  const circle = curve.Circle();
  const [center, axis, radius] = [
    xyz(circle.Location()),
    xyz(circle.Axis().Direction()),
    circle.Radius(),
  ];
  const line = cutByPlane(plane, center, axis);
  if (line?.kind !== "line") return null;
  // In the plane: the points of that line a radius from the circle's center.
  const [from, d] = [
    line.start,
    [line.end[0] - line.start[0], line.end[1] - line.start[1]] as const,
  ];
  const [middle, off] = [flat(plane, center), height(plane, center)];
  const t = (middle[0] - from[0]) * d[0] + (middle[1] - from[1]) * d[1];
  const foot: Vec2 = [from[0] + t * d[0], from[1] + t * d[1]];
  const half = radius ** 2 - off ** 2 - apart(foot, middle) ** 2;
  if (half < 0) return [];
  const reach = Math.sqrt(half);
  const points = [reach, -reach].map((r): Vec2 => [foot[0] + r * d[0], foot[1] + r * d[1]]);
  // An arc crosses only where it runs.
  if (oc.BRep_Tool.IsClosed(entity.shape)) return points;
  const [x, y] = [xyz(circle.XAxis().Direction()), xyz(circle.YAxis().Direction())];
  const up = cross(plane.normal, plane.x);
  return points.filter((point) => {
    const world = along(along(plane.origin, plane.x, point[0]), up, point[1]);
    const out = minus(world, center);
    const turn = 2 * Math.PI;
    let angle = Math.atan2(dot(out, y), dot(out, x));
    while (angle < curve.FirstParameter() - ZERO_ANGLE) angle += turn;
    return angle <= curve.LastParameter() + ZERO_ANGLE;
  });
}

/**
 * An edge's ends, dropped onto the plane. A circle seen edge on is a line there, whose ends are the
 * circle's outermost points; a whole one has no ends of its own, only OpenCascade's start.
 */
export function projectedEnds(oc: Oc, plane: SketchPlane, entity: Entity): Vec2[] {
  const own = oc.BRep_Tool.IsClosed(entity.shape)
    ? []
    : subShapes(oc, entity.shape, "VERTEX").map((vertex) =>
        flat(plane, xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex)))),
      );
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
  if (curveKind(curve) !== "Circle") return own;
  const position = curve.Circle().Position();
  const [x, y, z] = [position.XDirection(), position.YDirection(), position.Direction()].map(
    xyz,
  ) as unknown as [Vec3, Vec3, Vec3];
  if (Math.abs(dot(z, plane.normal)) > ZERO_ANGLE) return own;
  const out = cross(z, plane.normal);
  const turn = 2 * Math.PI;
  const outermost = [1, -1].flatMap((way) => {
    let angle = Math.atan2(way * dot(out, y), way * dot(out, x));
    while (angle < curve.FirstParameter() - ZERO_ANGLE) angle += turn;
    return angle <= curve.LastParameter() + ZERO_ANGLE
      ? [flat(plane, xyz(curve.Value(angle)))]
      : [];
  });
  // A half circle's ends are its outermost points too.
  return [...own, ...outermost.filter((p) => own.every((q) => apart(p, q) > ZERO_LENGTH))];
}

/** How far apart two pieces of flat geometry of one kind are; infinite for different kinds. */
export function gap(a: Drawn, b: SketchEntity | Drawn): number {
  if (a.kind === "point" && b.kind === "point") return apart(a.position, b.position);
  if (a.kind === "circle" && (b.kind === "circle" || b.kind === "arc"))
    return apart(a.center, b.center) + Math.abs(a.radius - b.radius);
  if (a.kind !== "line" || b.kind !== "line") return Number.POSITIVE_INFINITY;
  const [dx, dy] = [a.end[0] - a.start[0], a.end[1] - a.start[1]];
  const off = (p: Vec2) =>
    Math.abs(dx * (p[1] - a.start[1]) - dy * (p[0] - a.start[0])) / Math.hypot(dx, dy);
  return Math.max(off(b.start), off(b.end));
}
export type { Drawn };
