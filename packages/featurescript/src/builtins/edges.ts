import type { Entity } from "../geometry/Model.ts";
import { integrated, isIntegratedFast, type Measured } from "../geometry/Measure.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import {
  curveKind,
  subShapes,
  surfaceKind,
  xyz,
  type CurveKind,
  type Oc,
  type Shape,
  type SurfaceKind,
  ShapeSet,
} from "../geometry/occt.ts";

/** Edge and face math shared by the evaluators: parameters along edges, face normals, adjacency. */

export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const scaled = (v: Vec3, s: number): Vec3 => [v[0] * s, v[1] * s, v[2] * s];
export const plus = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const unit = (v: Vec3): Vec3 => scaled(v, 1 / Math.hypot(...v));

export const isReversed = (shape: Shape) => String(shape.Orientation()) === "TopAbs_REVERSED";

// Gauss-Legendre nodes and weights on [-1, 1], five points.
const NODES: readonly number[] = [
  0, -0.5384693101056831, 0.5384693101056831, -0.906179845938664, 0.906179845938664,
];
const WEIGHTS: readonly number[] = [
  0.5688888888888889, 0.47862867049936647, 0.47862867049936647, 0.23692688505618908,
  0.23692688505618908,
];
/** Arc length is found to this fraction of each piece's length, or the run stops. */
const LENGTH_TOLERANCE = 1e-12;
/** How much of a face's parameter box more is looked at for a point on its edge. */
const BESIDE_FACE = 1e-6;
/** Pieces each continuity interval starts as, before adaptive refinement. */
const MIN_PIECES = 8;
/** Halvings of a piece before arc length gives up. */
const MAX_DEPTH = 40;

/**
 * A point's parameters on a face's surface relative to the face's parameter box (0 to 1 across
 * it, as std's face evaluators take them), and how far the point is from the surface. Found by
 * projecting onto the surface within the box, so it works wherever on the face the point is,
 * edges and corners included. A point on an edge can lie a hair outside the box, where nothing in it
 * is square to the surface: then a little more of the surface is looked at.
 */
export function faceParameters(
  oc: Oc,
  shape: Shape,
  point: Vec3,
): { readonly parameters: readonly [number, number]; readonly off: number } | null {
  const face = oc.TopoDS.Face(shape);
  const box = oc.BRepTools.UVBounds(face);
  const [across, along] = [box.UMax - box.UMin, box.VMax - box.VMin];
  for (const more of [0, BESIDE_FACE]) {
    const projection = new oc.GeomAPI_ProjectPointOnSurf(
      new oc.gp_Pnt(...point),
      oc.BRep_Tool.Surface(face),
      box.UMin - more * across,
      box.UMax + more * across,
      box.VMin - more * along,
      box.VMax + more * along,
    );
    if (projection.NbPoints() === 0) continue;
    const { U, V } = projection.LowerDistanceParameters();
    // Back on the face, where it's a little farther from the point.
    const [u, v] = [
      Math.min(box.UMax, Math.max(box.UMin, U)),
      Math.min(box.VMax, Math.max(box.VMin, V)),
    ];
    const place = new oc.BRepAdaptor_Surface(face, false).Value(u, v);
    return {
      parameters: [(u - box.UMin) / across, (v - box.VMin) / along],
      off: place.Distance(new oc.gp_Pnt(...point)),
    };
  }
  return null;
}

/**
 * Positions along an edge for parameters in [0, 1], as std's edge evaluators take them: by arc
 * length (std's default, so 0.5 is the midpoint) or uniformly in the curve's own parameter. 0 is
 * the start in the chosen direction: the edge's own orientation, or reversed.
 *
 * Arc length integrates the curve's speed with adaptive Gauss-Legendre quadrature, starting from
 * the curve's own C3 breaks (every knot of a cubic spline), and inverts it with a bracketed
 * Newton search. `stop` ends the run if the length can't be found to `LENGTH_TOLERANCE`.
 */
export class EdgeWalk {
  readonly curve: InstanceType<Oc["BRepAdaptor_Curve"]>;
  readonly first: number;
  readonly last: number;
  readonly reversed: boolean;
  private readonly oc: Oc;
  private readonly stop: (message: string) => never;
  /** Converged pieces: their start parameters (plus the end) and the length up to each. */
  private table: { readonly u: number[]; readonly s: number[] } | undefined;

  constructor(
    oc: Oc,
    edge: Shape,
    reversed: boolean,
    stop: (message: string) => never = (message) => {
      throw new Error(message);
    },
  ) {
    this.oc = oc;
    this.curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    this.first = this.curve.FirstParameter();
    this.last = this.curve.LastParameter();
    this.reversed = reversed;
    this.stop = stop;
  }

  private speed(u: number): number {
    return Math.hypot(...xyz(this.curve.EvalD1(u).D1));
  }
  private gauss(a: number, b: number): number {
    const half = (b - a) / 2;
    const middle = (a + b) / 2;
    return NODES.reduce((sum, x, i) => sum + WEIGHTS[i]! * this.speed(middle + half * x), 0) * half;
  }

  /** The pieces' boundaries and cumulative lengths, built on first use. */
  private lengths(): { readonly u: number[]; readonly s: number[] } {
    if (this.table) return this.table;
    const shape = this.oc.GeomAbs_Shape.GeomAbs_C3;
    const count = this.curve.NbIntervals(shape);
    const breaks = new this.oc.NCollection_Array1_double(1, count + 1);
    this.curve.Intervals(breaks, shape);
    const u: number[] = [];
    const s: number[] = [0];
    const refine = (a: number, b: number, whole: number, depth: number) => {
      const middle = (a + b) / 2;
      const [left, right] = [this.gauss(a, middle), this.gauss(middle, b)];
      if (Math.abs(left + right - whole) <= LENGTH_TOLERANCE * Math.max(left + right, 1e-300)) {
        u.push(a, middle);
        s.push(s.at(-1)! + left, s.at(-1)! + left + right);
        return;
      }
      if (depth >= MAX_DEPTH)
        return this.stop("Arc length along this edge can't be found accurately enough locally.");
      refine(a, middle, left, depth + 1);
      refine(middle, b, right, depth + 1);
    };
    for (let i = 1; i <= count; i++) {
      const [a, b] = [breaks.Value(i), breaks.Value(i + 1)];
      for (let k = 0; k < MIN_PIECES; k++) {
        const [p, q] = [a + ((b - a) * k) / MIN_PIECES, a + ((b - a) * (k + 1)) / MIN_PIECES];
        refine(p, q, this.gauss(p, q), 0);
      }
    }
    u.push(this.last);
    this.table = { u, s };
    return this.table;
  }

  get length(): number {
    return this.lengths().s.at(-1)!;
  }

  /**
   * Where curve parameter `u` sits along this walk, from 0 at its start to 1 at its end: by arc
   * length, or uniformly in the curve's own parameter. The inverse of `parameter` on the edge.
   */
  fraction(u: number, arcLength: boolean): number {
    let along: number;
    if (!arcLength) along = (u - this.first) / (this.last - this.first);
    else {
      const { u: breaks, s } = this.lengths();
      // The piece holding u, by binary search; its length up to u by one Gauss rule.
      let lo = 0;
      let hi = breaks.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (breaks[mid]! <= u) lo = mid;
        else hi = mid;
      }
      along = (s[lo]! + this.gauss(breaks[lo]!, u)) / s.at(-1)!;
    }
    return this.reversed ? 1 - along : along;
  }

  /** The curve parameter at `t`, measured from this walk's start. */
  parameter(t: number, arcLength: boolean): number {
    const along = this.reversed ? 1 - t : t;
    if (!arcLength) return this.first + along * (this.last - this.first);
    const { u, s } = this.lengths();
    const total = s.at(-1)!;
    const target = along * total;
    if (target <= 0) return this.first + target / Math.max(this.speed(this.first), 1e-300);
    if (target >= total)
      return this.last + (target - total) / Math.max(this.speed(this.last), 1e-300);
    // The piece holding the target length, by binary search.
    let lo = 0;
    let hi = s.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (s[mid]! <= target) lo = mid;
      else hi = mid;
    }
    // Newton on length(u[lo]..x) = target - s[lo], kept inside the piece, bisecting when it strays.
    let [low, high] = [u[lo]!, u[hi]!];
    let x = low + ((target - s[lo]!) / (s[hi]! - s[lo]! || 1)) * (high - low);
    for (let i = 0; i < 60; i++) {
      const error = s[lo]! + this.gauss(u[lo]!, x) - target;
      if (Math.abs(error) <= LENGTH_TOLERANCE * total) return x;
      if (error > 0) high = x;
      else low = x;
      const step = x - error / Math.max(this.speed(x), 1e-300);
      x = step > low && step < high ? step : (low + high) / 2;
      if (high - low <= 1e-15 * Math.max(1, Math.abs(x))) return x;
    }
    return this.stop("Arc length along this edge can't be inverted accurately enough locally.");
  }

  /** Point and unit tangent (in the walk's direction) at curve parameter `u`. */
  at(u: number): { point: Vec3; direction: Vec3 } {
    const result = this.curve.EvalD1(u);
    const direction = unit(xyz(result.D1));
    return {
      point: xyz(result.Point),
      direction: this.reversed ? scaled(direction, -1) : direction,
    };
  }
}

/**
 * Whether `face` uses `edge` against its curve's direction. Walking the edge the way the face uses
 * it keeps the face on the left, looking down the face's outward normal. Null when the face doesn't
 * bound the edge. The face must come from its body, so its orientation is the body's.
 */
export function reversedInFace(oc: Oc, face: Shape, edge: Shape): boolean | null {
  const inFace = subShapes(oc, face, "EDGE").find((candidate) => candidate.IsSame(edge));
  return inFace ? isReversed(inFace) : null;
}

/** A face's outward unit normal (following the face's orientation) at surface parameters (u, v). */
function faceNormal(oc: Oc, face: Shape, u: number, v: number): Vec3 {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  const result = surface.EvalD1(u, v);
  const normal = unit(cross(xyz(result.D1U), xyz(result.D1V)));
  return isReversed(face) ? scaled(normal, -1) : normal;
}

/** The outward normal of `face` where it meets `edge`, at the edge's curve parameter `u`. */
export function faceNormalOnEdge(oc: Oc, face: Shape, edge: Shape, u: number): Vec3 {
  const uv = new oc.BRepAdaptor_Curve2d(oc.TopoDS.Edge(edge), oc.TopoDS.Face(face)).Value(u);
  return faceNormal(oc, face, uv.X(), uv.Y());
}

/** The faces of `body` that `edge` bounds, in the body's own orientation. */
export function facesAround(oc: Oc, body: Entity, edge: Shape): readonly Shape[] {
  let around = edgeFaces.get(body.shape);
  if (!around) {
    edgeFaces.set(body.shape, (around = new ShapeSet<Shape[]>(oc)));
    for (const face of subShapes(oc, body.shape, "FACE"))
      for (const bound of subShapes(oc, face, "EDGE"))
        around.set(bound, [...(around.get(bound) ?? []), face]);
  }
  return around.get(edge) ?? [];
}
/** The faces around each edge, by body shape. Shapes are never changed in place. */
const edgeFaces = new WeakMap<Shape, ShapeSet<Shape[]>>();

/** The edge's two faces turn by less than this (radians) where std calls the edge smooth. */
const SMOOTH_ANGLE = 1e-7;
/** Points of an edge where convexity is sampled, as fractions of its parameter range. */
const CONVEXITY_SAMPLES = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95];

/**
 * The interior angle between an edge's two faces, sampled along it. With t the edge's direction
 * as the first face uses it (that face on the left) and n1, n2 the outward normals, (n1 x n2) . t
 * is the sine of the turn: positive where the edge is convex. Edges without two faces, and faces
 * folding back onto each other, `stop` the run.
 */
export function edgeConvexity(
  oc: Oc,
  body: Entity,
  edge: Shape,
  stop: (message: string) => never,
): string {
  const faces = facesAround(oc, body, edge);
  if (faces.length !== 2)
    return stop(
      `evEdgeConvexity on an edge with ${faces.length} face${faces.length === 1 ? "" : "s"} (a sheet's boundary or a wire) is not supported locally yet.`,
    );
  const [first, second] = faces as [Shape, Shape];
  const walk = new EdgeWalk(oc, edge, reversedInFace(oc, first, edge)!);
  const kinds = new Set(
    CONVEXITY_SAMPLES.map((t) => {
      const u = walk.parameter(t, false);
      const n1 = faceNormalOnEdge(oc, first, edge, u);
      const n2 = faceNormalOnEdge(oc, second, edge, u);
      const turn = dot(cross(n1, n2), walk.at(u).direction);
      if (Math.abs(turn) < SMOOTH_ANGLE)
        return dot(n1, n2) > 0
          ? "SMOOTH"
          : stop(
              "evEdgeConvexity where two faces fold back onto each other is not supported locally yet.",
            );
      return turn > 0 ? "CONVEX" : "CONCAVE";
    }),
  );
  return kinds.size === 1 ? [...kinds][0]! : "VARIABLE";
}

/**
 * A conical face as std's `Cone` describes it: frame at the apex, Z into the cone, the half angle
 * between Z and the surface. Read from the surface itself (this build has no gp_Cone): opposite
 * rulings at u = 0 and PI give the axis, the radius and how it grows.
 */
export function coneOf(oc: Oc, face: Shape) {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  const bounds = oc.BRepTools.UVBounds(oc.TopoDS.Face(face));
  const v = (bounds.VMin + bounds.VMax) / 2;
  const [at0, atPi] = [surface.EvalD1(0, v), surface.EvalD1(Math.PI, v)];
  const [p0, pPi] = [xyz(at0.Point), xyz(atPi.Point)];
  const [d0, dPi] = [xyz(at0.D1V), xyz(atPi.D1V)];
  const across = minus(p0, pPi);
  const x = unit(across);
  const radius = Math.hypot(...across) / 2;
  // Along a ruling (per unit v): cos(angle) along the axis, sin(angle) outward along x.
  const axial = scaled([d0[0] + dPi[0], d0[1] + dPi[1], d0[2] + dPi[2]], 0.5);
  const cos = Math.hypot(...axial);
  const sin = dot(scaled(minus(d0, dPi), 0.5), x);
  const axis = scaled(axial, 1 / cos);
  const center = scaled([p0[0] + pPi[0], p0[1] + pPi[1], p0[2] + pPi[2]], 0.5);
  // The radius reaches zero `radius * cos / sin` back along the axis.
  const apex = minus(center, scaled(axis, (radius * cos) / sin));
  return {
    apex,
    x,
    z: sin > 0 ? axis : scaled(axis, -1),
    halfAngle: Math.atan2(Math.abs(sin), cos),
  };
}

/**
 * A face's curvature across an edge at the edge's curve parameter `u`, with std's sign (positive
 * where the face bends away from its outward normal, like an exterior fillet): the normal
 * curvature in the face's tangent plane, square to the edge.
 */
function curvatureAcross(oc: Oc, face: Shape, edge: Shape, u: number, tangent: Vec3): number {
  const uv = new oc.BRepAdaptor_Curve2d(oc.TopoDS.Edge(edge), oc.TopoDS.Face(face)).Value(u);
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  const r = surface.EvalD2(uv.X(), uv.Y());
  const [su, sv] = [xyz(r.D1U), xyz(r.D1V)];
  const n = scaled(unit(cross(su, sv)), isReversed(face) ? -1 : 1);
  const w = cross(n, tangent);
  const [e, f, g] = [dot(su, su), dot(su, sv), dot(sv, sv)];
  const [wu, wv] = [dot(w, su), dot(w, sv)];
  const det = e * g - f * f;
  const [a, b] = [(g * wu - f * wv) / det, (e * wv - f * wu) / det];
  const second =
    dot(xyz(r.D2U), n) * a * a + 2 * dot(xyz(r.D2UV), n) * a * b + dot(xyz(r.D2V), n) * b * b;
  const first = e * a * a + 2 * f * a * b + g * b * b;
  return -second / first;
}

/** Curvatures below this (1/m) count as flat for std's convex and concave edge rules. */
const FLAT = 1e-6;

/**
 * How an edge joins its two faces along its whole length, as std's qTangentConnectedFaces,
 * qConvexConnectedFaces and qConcaveConnectedFaces define it. Tangent: the faces' normals agree
 * (within `tangentAngle` radians, default `SMOOTH_ANGLE`). Convex: the faces turn outward, or meet
 * tangentially where one face bends away from its normal and the other is flat or bends away too
 * (an exterior fillet's edges); concave the reverse. An edge without two faces joins nothing.
 */
export function edgeJoint(
  oc: Oc,
  body: Entity,
  edge: Shape,
  tangentAngle = SMOOTH_ANGLE,
): { tangent: boolean; convex: boolean; concave: boolean } {
  const faces = facesAround(oc, body, edge);
  if (faces.length !== 2) return { tangent: false, convex: false, concave: false };
  const [first, second] = faces as [Shape, Shape];
  const walk = new EdgeWalk(oc, edge, reversedInFace(oc, first, edge)!);
  const samples = CONVEXITY_SAMPLES.map((t) => {
    const u = walk.parameter(t, false);
    const n1 = faceNormalOnEdge(oc, first, edge, u);
    const n2 = faceNormalOnEdge(oc, second, edge, u);
    const direction = walk.at(u).direction;
    const turn = dot(cross(n1, n2), direction);
    const angle = Math.atan2(Math.hypot(...cross(n1, n2)), dot(n1, n2));
    const smooth = Math.abs(turn) < SMOOTH_ANGLE && dot(n1, n2) > 0;
    const bends = smooth
      ? [
          curvatureAcross(oc, first, edge, u, direction),
          curvatureAcross(oc, second, edge, u, direction),
        ]
      : [0, 0];
    return { turn, angle, smooth, bends };
  });
  const out = (k: readonly number[]) => Math.max(...k) > FLAT && Math.min(...k) >= -FLAT;
  const into = (k: readonly number[]) => Math.min(...k) < -FLAT && Math.max(...k) <= FLAT;
  return {
    tangent: samples.every((sample) => sample.angle <= tangentAngle),
    convex: samples.every((sample) => (sample.smooth ? out(sample.bends) : sample.turn > 0)),
    concave: samples.every((sample) => (sample.smooth ? into(sample.bends) : sample.turn < 0)),
  };
}

/** Surfaces, and boundary curves in their parameter plane, that fixed-order integration gets exact. */
const FIXED_ORDER_SURFACES = new Set<SurfaceKind>(["Plane", "Cylinder", "Cone", "Sphere", "Torus"]);
const FIXED_ORDER_BOUNDARIES = new Set<CurveKind>(["Line", "Circle", "Ellipse"]);

/**
 * Whether OpenCascade's fixed-order integration is exact (to rounding) on a face: an elementary
 * surface bounded by lines, circles and ellipses in its parameter plane. It integrates along those
 * boundary curves, so a spline there is as bad as a spline surface: 2e-5 off on a cylinder cut by
 * another, 1e-7 on a sphere cut by a slanted plane, 0.17% on a rational cylinder.
 */
function fixedOrderExact(oc: Oc, shape: Shape): boolean {
  const face = oc.TopoDS.Face(shape);
  const surface = new oc.BRepAdaptor_Surface(face, false);
  const kind = surfaceKind(surface);
  surface.delete();
  if (!FIXED_ORDER_SURFACES.has(kind)) return false;
  return subShapes(oc, shape, "EDGE").every((edge) => {
    const curve = new oc.BRepAdaptor_Curve2d(oc.TopoDS.Edge(edge), face);
    const isExact = FIXED_ORDER_BOUNDARIES.has(curveKind(curve));
    curve.delete();
    return isExact;
  });
}

/**
 * Curves whose length and moments fixed-order integration gets to rounding: their speed is
 * constant. An ellipse's isn't (fixed order is 3.9e-4 off on an arc).
 */
const FIXED_ORDER_CURVES = new Set<CurveKind>(["Line", "Circle"]);

/**
 * An edge's length, centroid and moments. Lines and circles take OpenCascade's fixed-order rule
 * whole; other curves take it on pieces (from the curve's C3 breaks, `MIN_PIECES` each), each
 * halved until its length agrees with its halves' to `LENGTH_TOLERANCE`. In one piece, fixed order
 * is 4.5e-4 short on a quadratic spline bent 90 degrees. `stop` ends the run if a piece won't
 * settle.
 */
function edgeProperties(
  oc: Oc,
  edge: Shape,
  stop: (message: string) => never,
): InstanceType<Oc["GProp_GProps"]> {
  const props = new oc.GProp_GProps();
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
  if (oc.BRep_Tool.Degenerated(oc.TopoDS.Edge(edge)) || FIXED_ORDER_CURVES.has(curveKind(curve))) {
    oc.BRepGProp.LinearProperties(edge, props, false, false);
    return props;
  }
  // The edge's own curve, placed; each piece is an edge on it.
  const geometry = oc.BRep_Tool.Curve(oc.TopoDS.Edge(edge), 0, 0).returnValue;
  const piece = (a: number, b: number) => {
    const one = new oc.GProp_GProps();
    oc.BRepGProp.LinearProperties(
      new oc.BRepBuilderAPI_MakeEdge(geometry, a, b).Edge(),
      one,
      false,
      false,
    );
    return one;
  };
  const shape = oc.GeomAbs_Shape.GeomAbs_C3;
  const count = curve.NbIntervals(shape);
  const breaks = new oc.NCollection_Array1_double(1, count + 1);
  curve.Intervals(breaks, shape);
  for (let i = 1; i <= count; i++) {
    const [a, b] = [breaks.Value(i), breaks.Value(i + 1)];
    for (let k = 0; k < MIN_PIECES; k++) {
      const [p, q] = [a + ((b - a) * k) / MIN_PIECES, a + ((b - a) * (k + 1)) / MIN_PIECES];
      settle(props, piece, [p, q], () =>
        stop("An edge's length can't be found accurately enough locally."),
      );
    }
  }
  return props;
}

/**
 * Adds to `props` what `piece` measures from `from` to `to`, halved until a piece measures as much as
 * its halves to `LENGTH_TOLERANCE`.
 */
function settle(
  props: InstanceType<Oc["GProp_GProps"]>,
  piece: (from: number, to: number) => InstanceType<Oc["GProp_GProps"]>,
  [from, to]: readonly [number, number],
  stop: () => never,
  whole = piece(from, to),
  depth = 0,
): void {
  const middle = (from + to) / 2;
  const [left, right] = [piece(from, middle), piece(middle, to)];
  const sum = left.Mass() + right.Mass();
  if (Math.abs(sum - whole.Mass()) <= LENGTH_TOLERANCE * Math.max(sum, 1e-300)) {
    props.Add(left, 1);
    props.Add(right, 1);
    return;
  }
  if (depth >= MAX_DEPTH) stop();
  settle(props, piece, [from, middle], stop, left, depth + 1);
  settle(props, piece, [middle, to], stop, right, depth + 1);
}

/**
 * Whether {@link properties} gets `shape`'s size for a dimension exact (to rounding). Others also
 * have boundaries OpenCascade only approximates: equal halves of a cylinder cut at a slant came out
 * up to 1e-4 apart.
 */
export function exactlyMeasured(oc: Oc, shape: Shape, dimension: number): boolean {
  if (dimension === 1)
    return subShapes(oc, shape, "EDGE").every((edge) =>
      FIXED_ORDER_CURVES.has(curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge)))),
    );
  return subShapes(oc, shape, "FACE").every((face) => fixedOrderExact(oc, face));
}

/**
 * The size of `shape` in a dimension (3 volume, 2 area, 1 length) with its center and moments, at unit
 * density. Shapes whose every face OpenCascade's fixed order gets exact use it, as that's fastest; the
 * rest are integrated here (`integrated`). Lengths add up edge by edge (`edgeProperties`). `stop` ends
 * the run when something can't be measured well.
 */
export function properties(
  oc: Oc,
  shape: Shape,
  dimension: number,
  stop: (message: string) => never,
): Measured {
  // From a point of its own, not to lose a small shape's moments far from the origin.
  const [vertex] = subShapes(oc, shape, "VERTEX");
  const from = vertex ? oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex)) : new oc.gp_Pnt(0, 0, 0);
  const props = new oc.GProp_GProps(from);
  try {
    if (dimension === 1)
      for (const edge of subShapes(oc, shape, "EDGE")) {
        const one = edgeProperties(oc, edge, stop);
        props.Add(one, 1);
        one.delete();
      }
    else if (!subShapes(oc, shape, "FACE").every((face) => fixedOrderExact(oc, face)))
      return (
        integrated(oc, shape, dimension === 3 ? 3 : 2) ??
        stop(
          `The ${dimension === 3 ? "volume" : "area"} of this shape can't be found accurately enough locally.`,
        )
      );
    else if (dimension === 3) oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
    else oc.BRepGProp.SurfaceProperties(shape, props, true, false);
    return measuredOf(oc, props);
  } finally {
    props.delete();
    from.delete();
  }
}

/** What OpenCascade measured. The binding can't return its matrix, so that's read axis by axis. */
function measuredOf(oc: Oc, props: InstanceType<Oc["GProp_GProps"]>): Measured {
  const size = props.Mass();
  const center = xyz(props.CentreOfMass());
  const middle = new oc.gp_Pnt(...center);
  const about = (direction: Vec3) => {
    const way = new oc.gp_Dir(...direction);
    const axis = new oc.gp_Ax1(middle, way);
    const moment = props.MomentOfInertia(axis);
    axis.delete();
    way.delete();
    return moment;
  };
  const [x, y, z] = [about([1, 0, 0]), about([0, 1, 0]), about([0, 0, 1])];
  // About a line between two axes, twice the moment is theirs together less four times xy.
  const between = (direction: Vec3, a: number, b: number) => (a + b) / 2 - about(direction);
  return {
    size,
    center,
    spread: [
      (y + z - x) / 2,
      (z + x - y) / 2,
      (x + y - z) / 2,
      between([1, 1, 0], x, y),
      between([0, 1, 1], y, z),
      between([1, 0, 1], z, x),
    ],
  };
}

/** Several measured together. */
export function together(parts: readonly Measured[]): Measured {
  const size = parts.reduce((sum, part) => sum + part.size, 0);
  const center = [0, 1, 2].map(
    (axis) => parts.reduce((sum, part) => sum + part.size * part.center[axis]!, 0) / size,
  ) as unknown as Vec3;
  const pairs = [
    [0, 0],
    [1, 1],
    [2, 2],
    [0, 1],
    [1, 2],
    [2, 0],
  ] as const;
  const spread = pairs.map(([a, b], i) =>
    parts.reduce(
      (sum, part) =>
        sum +
        part.spread[i]! +
        part.size * (part.center[a] - center[a]) * (part.center[b] - center[b]),
      0,
    ),
  );
  return { size, center, spread };
}

/**
 * A solid's volume (cubic meters) and center of mass (meters) at even density, as `evVolume` and
 * `evApproximateMassProperties` give them; null if they can't be found accurately enough.
 */
export function measureSolid(
  oc: Oc,
  solid: Shape,
): { readonly volume: number; readonly center: Vec3 } | null {
  const refused = new Error("not accurate enough");
  try {
    const { size, center } = properties(oc, solid, 3, () => {
      throw refused;
    });
    return { volume: size, center };
  } catch (error) {
    if (error === refused) return null;
    throw error;
  }
}

/** Faces on which the kernel skips the knots of a spline at the edge. */
const SKIPPED_ON = new Set<SurfaceKind>(["Plane", "SurfaceOfExtrusion", "SurfaceOfRevolution"]);

/** Whether a shape has a spline of several spans round a face the kernel then measures wrong. */
function hasKnottedOutline(oc: Oc, shape: Shape): boolean {
  const isKnotted = (edge: Shape) => {
    const topo = oc.TopoDS.Edge(edge);
    if (oc.BRep_Tool.Degenerated(topo)) return false;
    const curve = new oc.BRepAdaptor_Curve(topo);
    const spans =
      curveKind(curve) === "BSplineCurve" ? curve.NbIntervals(oc.GeomAbs_Shape.GeomAbs_CN) : 1;
    curve.delete();
    return spans > 1;
  };
  const faces = subShapes(oc, shape, "FACE").map((face) => {
    const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), false);
    const kind = surfaceKind(surface);
    surface.delete();
    return { face, kind };
  });
  // Between a spline surface's own knots the kernel does stop. Parts of flat and round faces alone
  // have no such outline.
  return (
    faces.some(({ kind }) => !FIXED_ORDER_SURFACES.has(kind)) &&
    faces.some(
      ({ face, kind }) => SKIPPED_ON.has(kind) && subShapes(oc, face, "EDGE").some(isKnotted),
    )
  );
}

/** What a shell encloses, below zero when it's inside out; null if that can't be found. */
export function signedVolume(oc: Oc, shape: Shape): number | null {
  if (hasKnottedOutline(oc, shape)) return integrated(oc, shape, 3)?.size ?? null;
  const props = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
  const volume = props.Mass();
  props.delete();
  return volume;
}
export const UNMEASURED = "How much this shape encloses can't be found accurately enough locally.";

/**
 * `solid` with its outside out, and whether it already was. By its volume, unless that would take
 * long: then by which side of it is endless.
 */
export function turnedOut(
  oc: Oc,
  solid: Shape,
): { readonly solid: Shape; readonly wasInsideOut: boolean } {
  const isSlow = () =>
    subShapes(oc, solid, "FACE").some((face) => {
      const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), false);
      const kind = surfaceKind(surface);
      surface.delete();
      return !isIntegratedFast(kind);
    });
  const isSolid = String(solid.ShapeType()) === "TopAbs_SOLID";
  if (isSolid && hasKnottedOutline(oc, solid) && isSlow()) {
    const copy = oc.TopoDS.Solid(solid.Oriented(solid.Orientation()));
    if (oc.BRepLib.OrientClosedSolid(copy))
      return copy.IsPartner(solid)
        ? { solid, wasInsideOut: false }
        : { solid: copy, wasInsideOut: true };
  }
  const volume = signedVolume(oc, solid) ?? 0;
  return volume <= 0
    ? { solid: solid.Reversed(), wasInsideOut: true }
    : { solid, wasInsideOut: false };
}
