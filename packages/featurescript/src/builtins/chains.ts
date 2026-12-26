import type { Entity } from "../geometry/Model.ts";
import { curveKind, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import type { BuiltinCall } from "../runtime/Interpreter.ts";

/**
 * Lines and arcs of a sketch that a thin wall or a surface is made of, in chains, flat in their plane.
 */

export type Vec2 = readonly [number, number];
/** A line, or an arc about `center` with `turn` 1 counterclockwise, -1 clockwise, from `from` to `to`. */
export interface Segment {
  readonly from: Vec2;
  readonly to: Vec2;
  readonly arc: { readonly center: Vec2; readonly turn: 1 | -1; readonly whole: boolean } | null;
}
/** Ends nearer than this meet, in meters; nearer than {@link APART} it isn't known if they do. */
const MEET = 1e-8;
export const APART = 1e-6;
/** The sine of the angle between two ways that are the same. */
export const SAME_WAY = 1e-7;

export const minus = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const plus = (a: Vec2, b: Vec2, by = 1): Vec2 => [a[0] + by * b[0], a[1] + by * b[1]];
export const size = (a: Vec2) => Math.hypot(a[0], a[1]);
export const cross = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];
export const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
const unit = (a: Vec2): Vec2 => [a[0] / size(a), a[1] / size(a)];
export const rightOf = (way: Vec2): Vec2 => [way[1], -way[0]];

export const turned = ({ from, to, arc }: Segment): Segment => ({
  from: to,
  to: from,
  arc: arc && { ...arc, turn: arc.turn === 1 ? -1 : 1 },
});
/** The way a segment runs at its start or end. */
export const wayAt = ({ from, to, arc }: Segment, end: "from" | "to"): Vec2 => {
  if (!arc) return unit(minus(to, from));
  const out = unit(minus(end === "from" ? from : to, arc.center));
  return [-out[1] * arc.turn, out[0] * arc.turn];
};
/** How far an arc turns, in radians. */
const angleOf = ({ from, to, arc }: Segment) => {
  if (!arc) return 0;
  if (arc.whole) return 2 * Math.PI;
  const [a, b] = [minus(from, arc.center), minus(to, arc.center)];
  const angle = Math.atan2(cross(a, b) * arc.turn, dot(a, b));
  return angle > 0 ? angle : angle + 2 * Math.PI;
};

/** Coordinates in the plane through `origin` square to `normal`. */
interface Flat {
  readonly normal: Vec3;
  readonly x: Vec3;
  readonly flat: (point: Vec3) => Vec2;
  readonly raised: (at: Vec2) => Vec3;
  /** How far a point is from the plane. */
  readonly above: (point: Vec3) => number;
}
export function flatAt(origin: Vec3, normal: Vec3): Flat {
  const x = squareTo(normal);
  const y = cross3(normal, x);
  return {
    normal,
    x,
    flat: (point) => [dot3(minus3(point, origin), x), dot3(minus3(point, origin), y)],
    raised: ([u, v]) => [
      origin[0] + u * x[0] + v * y[0],
      origin[1] + u * x[1] + v * y[1],
      origin[2] + u * x[2] + v * y[2],
    ],
    above: (point) => Math.abs(dot3(minus3(point, origin), normal)),
  };
}
/** Where an edge starts. */
export function startOf(oc: Oc, shape: Shape): Vec3 {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape));
  return xyz(curve.Value(curve.FirstParameter()));
}

/** A picked edge in `plane`, the way it's drawn. `what` is made of it. */
export function segmentOf(
  call: BuiltinCall,
  oc: Oc,
  { shape, sketch }: Entity,
  { normal, flat, above }: Flat,
  what: "thin wall" | "surface",
): Segment {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape));
  const kind = curveKind(curve);
  const severalPlanes = `A ${what} of curves in several planes, or at a slant to theirs, is not supported locally yet.`;
  const [from, to] = [curve.FirstParameter(), curve.LastParameter()].map((t) =>
    flat(xyz(curve.Value(t))),
  ) as [Vec2, Vec2];
  if (
    [curve.FirstParameter(), curve.LastParameter()].some((t) => above(xyz(curve.Value(t))) > MEET)
  )
    return call.unsupported(severalPlanes);
  if (kind !== "Line" && kind !== "Circle")
    return call.unsupported(`A ${what} of splines or ellipses is not supported locally yet.`);
  // A line or arc hardly there, or an arc hardly open, comes out as another shape too easily.
  // OpenCascade takes an arc that short for closed, or for a hair over a turn. A circle is just one.
  const turns = Math.abs(curve.LastParameter() - curve.FirstParameter()) / (2 * Math.PI);
  const whole = kind === "Circle" && Math.abs(turns - 1) < 1e-14;
  if (!whole && size(minus(from, to)) < APART)
    return call.unsupported(
      `A ${what} of a curve whose ends lie less than 0.001 mm apart is not supported locally.`,
    );
  if (kind === "Line") return { from, to, arc: null };
  const circle = curve.Circle();
  const axis = xyz(circle.Axis().Direction());
  // How far out of the plane its slant takes it.
  if (Math.hypot(...cross3(axis, normal)) * circle.Radius() > MEET)
    return call.unsupported(severalPlanes);
  if (sketch?.clockwise)
    return call.unsupported(
      "Which way a clockwise circle or arc runs in Onshape isn't known locally.",
    );
  const turn = dot3(axis, normal) > 0 ? 1 : -1;
  return { from, to, arc: { center: flat(xyz(circle.Location())), turn, whole } };
}

/** The edge of a segment, which runs its way. */
export function edgeOf(oc: Oc, { normal, raised }: Flat, segment: Segment) {
  const { from, to, arc } = segment;
  const point = (at: Vec2) => new oc.gp_Pnt(...raised(at));
  if (!arc) return new oc.BRepBuilderAPI_MakeEdge(point(from), point(to)).Edge();
  const out = minus(from, arc.center);
  const frame = new oc.gp_Ax2(
    point(arc.center),
    new oc.gp_Dir(normal[0] * arc.turn, normal[1] * arc.turn, normal[2] * arc.turn),
    new oc.gp_Dir(...minus3(raised(from), raised(arc.center))),
  );
  const circle = new oc.gp_Circ(frame, size(out));
  return isWhole(segment)
    ? new oc.BRepBuilderAPI_MakeEdge(circle).Edge()
    : new oc.BRepBuilderAPI_MakeEdge(circle, 0, angleOf(segment)).Edge();
}
/** Whether a segment is a whole circle. */
export const isWhole = ({ arc }: Segment) => arc?.whole === true;

export interface Chain {
  /** The picked edge it starts from. */
  readonly first: Segment;
  /** The picked edges in the chain's order, and the same ones running its way. */
  readonly picked: readonly Segment[];
  readonly segments: readonly Segment[];
  readonly closed: boolean;
  /** Some of its edges were drawn against its way. */
  readonly mixed: boolean;
}

/** `edges` in chains, each the way its first picked edge runs. */
export function chainsOf(
  call: BuiltinCall,
  edges: readonly Segment[],
  what: "thin wall" | "surface",
): Chain[] {
  const met = (a: Vec2, b: Vec2) => {
    const apart = size(minus(a, b));
    return apart > MEET && apart < APART
      ? call.unsupported(
          `Two lines of this ${what} nearly meet. Whether Onshape joins them isn't known; draw them to the same point.`,
        )
      : apart <= MEET;
  };
  const left = new Set(edges);
  const chains: Chain[] = [];
  for (const first of edges) {
    if (!left.delete(first)) continue;
    const links = [{ one: first, way: first }];
    const forked = (): never =>
      call.unsupported(
        `More than two lines of this ${what} meet at a point, or two run over each other. What Onshape makes of that isn't known; pick each line once.`,
      );
    const next = (at: Vec2) => {
      const found = [...left].flatMap((one) => [
        ...(met(one.from, at) ? [{ one, way: one }] : []),
        ...(met(one.to, at) ? [{ one, way: turned(one) }] : []),
      ]);
      if (found.length > 1) return forked();
      const [only] = found;
      if (only) left.delete(only.one);
      return only;
    };
    const isClosed = () => met(links[0]!.way.from, links.at(-1)!.way.to);
    const onward = () => (isClosed() ? undefined : next(links.at(-1)!.way.to));
    for (let link = onward(); link; link = onward()) links.push(link);
    if (!isClosed())
      for (let link = next(first.from); link; link = next(link.way.to))
        links.unshift({ one: link.one, way: turned(link.way) });
    // Where a loop closes, two lines have met already.
    if (isClosed() && next(first.from)) forked();
    chains.push({
      first,
      picked: links.map(({ one }) => one),
      segments: links.map(({ way }) => way),
      closed: isClosed(),
      mixed: links.some(({ one, way }) => one.from !== way.from),
    });
  }
  return chains;
}

/** Whether a closed chain runs counterclockwise around what it encloses. */
export const isCounterclockwise = (segments: readonly Segment[]) =>
  segments.reduce((sum, segment) => {
    const { from, to, arc } = segment;
    const angle = angleOf(segment);
    const radius = arc ? size(minus(from, arc.center)) : 0;
    return sum + cross(from, to) + (arc ? arc.turn * radius ** 2 * (angle - Math.sin(angle)) : 0);
  }, 0) > 0;

/** Whether a chain or outline touches itself anywhere but where one segment runs into the next. */
export const runsOver = (segments: readonly Segment[], closed: boolean) =>
  segments.some((a, i) =>
    segments
      .slice(i + 1)
      .some((b, j) => meets(a, b, j === 0 || (closed && i === 0 && j === segments.length - 2))),
  );
/** Whether two segments touch; where the next one starts doesn't count for `neighbors`. */
export const meets = (a: Segment, b: Segment, neighbors = false) =>
  places(a, b).some((at) => {
    const isEnd = ({ from, to }: Segment) => [from, to].some((p) => size(minus(p, at)) < APART);
    return !(neighbors && isEnd(a) && isEnd(b)) && holds(a, at) && holds(b, at);
  });
/** Whether a point on a segment's line or circle is on the segment itself, or right at its end. */
function holds(segment: Segment, at: Vec2): boolean {
  const { from, to, arc } = segment;
  if ([from, to].some((end) => size(minus(end, at)) < APART)) return true;
  if (!arc) {
    const along = dot(minus(at, from), unit(minus(to, from)));
    return along > 0 && along < size(minus(to, from));
  }
  if (isWhole(segment)) return true;
  return angleOf({ from, to: at, arc }) < angleOf(segment);
}
/** Where the lines or circles of two segments meet; an end of each where they're the same one. */
function places(a: Segment, b: Segment): readonly Vec2[] {
  if (!a.arc && !b.arc) {
    const [u, v] = [minus(a.to, a.from), minus(b.to, b.from)];
    const turn = cross(u, v) / (size(u) * size(v));
    const apart = minus(b.from, a.from);
    if (Math.abs(turn) < SAME_WAY)
      return Math.abs(cross(unit(u), apart)) < APART ? [a.from, a.to, b.from, b.to] : [];
    return [plus(a.from, u, cross(apart, v) / cross(u, v))];
  }
  if (a.arc && b.arc) {
    const [p, q] = [size(minus(a.from, a.arc.center)), size(minus(b.from, b.arc.center))];
    const apart = minus(b.arc.center, a.arc.center);
    const d = size(apart);
    if (d < APART) return Math.abs(p - q) < APART ? [a.from, a.to, b.from, b.to] : [];
    const along = (d * d + p * p - q * q) / (2 * d);
    const aside = Math.sqrt(Math.max(0, p * p - along * along));
    if (Math.abs(along) > p + APART) return [];
    const base = plus(a.arc.center, unit(apart), along);
    return [1, -1].map((side) => plus(base, rightOf(unit(apart)), side * aside));
  }
  const [line, round] = a.arc ? [b, a] : [a, b];
  const { center } = round.arc!;
  const radius = size(minus(round.from, center));
  const way = unit(minus(line.to, line.from));
  const nearest = plus(line.from, way, dot(minus(center, line.from), way));
  const off = size(minus(nearest, center));
  if (off > radius + APART) return [];
  const aside = Math.sqrt(Math.max(0, radius * radius - off * off));
  return [1, -1].map((side) => plus(nearest, way, side * aside));
}

const minus3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
/** A unit square to `normal`. */
const squareTo = (normal: Vec3): Vec3 => {
  const side: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const across = cross3(cross3(normal, side), normal);
  const length = Math.hypot(...across);
  return [across[0] / length, across[1] / length, across[2] / length];
};
