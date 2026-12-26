import { addBodies, type Entity } from "../geometry/Model.ts";
import { curveKind, subShapes, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import { untag } from "../runtime/Value.ts";
import { map } from "./args.ts";
import { idOf, kernel, magnitude, normalized, resolve, vector } from "./geometryArgs.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

/**
 * The flat shape of a thin wall (std's `opOffsetWire`): lines and arcs of a sketch, given a thickness
 * to both sides. As recorded in Onshape:
 *
 * - `offset1` goes to the right of the first picked line, the way it's drawn; around a closed loop it
 *   goes outward, and a hole's or ring's own loop counts for itself;
 * - corners run on to a point, however sharp, and open ends are cut square.
 */

type Vec2 = readonly [number, number];
/** A line, or an arc about `center` with `turn` 1 counterclockwise, -1 clockwise, from `from` to `to`. */
interface Segment {
  readonly from: Vec2;
  readonly to: Vec2;
  readonly arc: { readonly center: Vec2; readonly turn: 1 | -1 } | null;
}
/** Ends nearer than this meet, in meters; nearer than {@link APART} it isn't known if they do. */
const MEET = 1e-8;
const APART = 1e-6;
/** The sine of the angle between two ways that are the same. */
const SAME_WAY = 1e-7;

const minus = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const plus = (a: Vec2, b: Vec2, by = 1): Vec2 => [a[0] + by * b[0], a[1] + by * b[1]];
const size = (a: Vec2) => Math.hypot(a[0], a[1]);
const cross = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];
const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
const unit = (a: Vec2): Vec2 => [a[0] / size(a), a[1] / size(a)];
const rightOf = (way: Vec2): Vec2 => [way[1], -way[0]];

const turned = ({ from, to, arc }: Segment): Segment => ({
  from: to,
  to: from,
  arc: arc && { center: arc.center, turn: arc.turn === 1 ? -1 : 1 },
});
/** The way a segment runs at its start or end. */
const wayAt = ({ from, to, arc }: Segment, end: "from" | "to"): Vec2 => {
  if (!arc) return unit(minus(to, from));
  const out = unit(minus(end === "from" ? from : to, arc.center));
  return [-out[1] * arc.turn, out[0] * arc.turn];
};
/** How far an arc turns, in radians. */
const angleOf = ({ from, to, arc }: Segment) => {
  if (!arc) return 0;
  const [a, b] = [minus(from, arc.center), minus(to, arc.center)];
  const angle = Math.atan2(cross(a, b) * arc.turn, dot(a, b));
  return angle > 0 ? angle : angle + 2 * Math.PI;
};

/** A wall's flat shape: what lies between two sides, right and left of its lines. */
interface Band {
  readonly closed: boolean;
  readonly sides: readonly [right: readonly Segment[], left: readonly Segment[]];
}
interface Chain {
  /** The picked edge it starts from. */
  readonly first: Segment;
  readonly segments: readonly Segment[];
  readonly closed: boolean;
}

/** `edges` in chains, each the way its first picked edge runs. */
function chainsOf(call: BuiltinCall, edges: readonly Segment[]): Chain[] {
  const met = (a: Vec2, b: Vec2) => {
    const apart = size(minus(a, b));
    return apart > MEET && apart < APART
      ? call.unsupported(
          "Two lines of this thin wall nearly meet. Whether Onshape joins them isn't known; draw them to the same point.",
        )
      : apart <= MEET;
  };
  const left = new Set(edges);
  const chains: Chain[] = [];
  for (const first of edges) {
    if (!left.delete(first)) continue;
    const segments = [first];
    const next = (at: Vec2) => {
      const found = [...left].flatMap((one) => [
        ...(met(one.from, at) ? [{ one, way: one }] : []),
        ...(met(one.to, at) ? [{ one, way: turned(one) }] : []),
      ]);
      if (found.length > 1)
        return call.unsupported(
          "More than two lines of this thin wall meet at a point, or two run over each other. What Onshape makes of that isn't known; pick each line once, or the sketch's region.",
        );
      const [only] = found;
      if (only) left.delete(only.one);
      return only?.way;
    };
    const isClosed = () => met(segments[0]!.from, segments.at(-1)!.to);
    for (let one = next(first.to); one; one = isClosed() ? undefined : next(one.to))
      segments.push(one);
    if (!isClosed())
      for (let one = next(first.from); one; one = next(turned(one).to))
        segments.unshift(turned(one));
    chains.push({ first, segments, closed: isClosed() });
  }
  return chains;
}

/** `chain` moved `by` to its right, or to its left where that's negative. */
function moved(
  call: BuiltinCall,
  { segments, closed }: Omit<Chain, "first">,
  by: number,
): readonly Segment[] {
  const tooThick = (): never =>
    call.unsupported(
      "A side of this thin wall is shorter than its corners need at this thickness. What Onshape makes of that isn't known; use a smaller thickness.",
    );
  const beside = segments.map((segment): Segment => {
    const { arc } = segment;
    const [from, to] = [
      plus(segment.from, rightOf(wayAt(segment, "from")), by),
      plus(segment.to, rightOf(wayAt(segment, "to")), by),
    ];
    // To the right of a counterclockwise arc is outside.
    if (arc && size(minus(segment.from, arc.center)) + by * arc.turn < APART) return tooThick();
    return { from, to, arc };
  });
  /** Where one runs into the next. */
  const corner = (index: number): Vec2 => {
    const [a, b] = [segments[index]!, segments[(index + 1) % segments.length]!];
    const [into, out] = [wayAt(a, "to"), wayAt(b, "from")];
    const at = beside[index]!.to;
    if (Math.abs(cross(into, out)) < SAME_WAY) {
      if (dot(into, out) > 0) return at;
      return call.unsupported("A thin wall that turns right back isn't supported locally.");
    }
    if (a.arc || b.arc)
      return call.unsupported(
        "How Onshape carries on an arc at a thin wall's corner isn't known. Make the arc run smoothly into the next line.",
      );
    const ahead = minus(beside[(index + 1) % segments.length]!.from, at);
    return plus(at, into, cross(ahead, out) / cross(into, out));
  };
  const corners = segments.map((_, index) =>
    closed || index < segments.length - 1 ? corner(index) : null,
  );
  return beside.map((segment, index): Segment => {
    const before = corners[index > 0 ? index - 1 : corners.length - 1] ?? segment.from;
    const after = corners[index] ?? segment.to;
    const made = { ...segment, from: before, to: after };
    const way = wayAt(segments[index]!, "from");
    if (!segment.arc && dot(minus(after, before), way) < APART) return tooThick();
    return made;
  });
}

/** Whether a closed chain runs counterclockwise around what it encloses. */
const isCounterclockwise = (segments: readonly Segment[]) =>
  segments.reduce((sum, segment) => {
    const { from, to, arc } = segment;
    const angle = angleOf(segment);
    const radius = arc ? size(minus(from, arc.center)) : 0;
    return sum + cross(from, to) + (arc ? arc.turn * radius ** 2 * (angle - Math.sin(angle)) : 0);
  }, 0) > 0;

export const OFFSET_WIRE_BUILTINS = {
  opOffsetWire: ([ctx, id, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "definition");
    const flag = (name: string) => untag(definition.getField(name)) === true;
    if (!flag("makeRegions"))
      return call.unsupported("opOffsetWire without regions is not supported locally yet.");
    const edges = resolve(call, model, oc, definition.getField("edges"));
    const [first] = edges;
    if (!first) return call.fail("Nothing to make a thin wall of.");
    const normal = normalized(vector(call, definition.getField("normal"), 3, "normal"));
    const [one, two] = ["offset1", "offset2"].map((name) =>
      magnitude(call, definition.getField(name), name),
    ) as [number, number];
    const [right, left] = flag("flip") ? [two, one] : [one, two];
    if (right < 0 || left < 0 || right + left < APART)
      return call.fail("A thin wall needs a thickness.");

    const origin = startOf(oc, first.shape);
    const x = squareTo(normal);
    const y = cross3(normal, x);
    const flat = (point: Vec3): Vec2 => {
      const away = minus3(point, origin);
      return [dot3(away, x), dot3(away, y)];
    };
    const raised = ([u, v]: Vec2): Vec3 => [
      origin[0] + u * x[0] + v * y[0],
      origin[1] + u * x[1] + v * y[1],
      origin[2] + u * x[2] + v * y[2],
    ];
    const segments = edges.map((edge) => segmentOf(call, oc, edge, normal, flat));
    // Only a sketch's own curve is known to run the way it's drawn, not a region's or a part's edge.
    const drawn = new Set(
      segments.filter((_, i) => typeof edges[i]!.sketch?.entityId === "string"),
    );
    const shapes = chainsOf(call, segments).map((chain): Band => {
      if (!chain.closed && right !== left && !drawn.has(chain.first))
        return call.unsupported(
          "Which side of this edge Onshape puts a thin wall's thickness on isn't known. Pick a line drawn in the sketch.",
        );
      // Around a loop the first thickness goes outward: to the right, counterclockwise.
      const way =
        chain.closed && !isCounterclockwise(chain.segments)
          ? { ...chain, segments: chain.segments.toReversed().map(turned) }
          : chain;
      return { closed: chain.closed, sides: [moved(call, way, right), moved(call, way, -left)] };
    });
    const plane = new oc.gp_Pln(
      new oc.gp_Ax3(new oc.gp_Pnt(...origin), new oc.gp_Dir(...normal), new oc.gp_Dir(...x)),
    );
    const point = (at: Vec2) => new oc.gp_Pnt(...raised(at));
    const edgeOf = (segment: Segment) => {
      const { from, to, arc } = segment;
      if (!arc) return new oc.BRepBuilderAPI_MakeEdge(point(from), point(to)).Edge();
      const out = minus(from, arc.center);
      const direction = minus3(raised(from), raised(arc.center));
      const frame = new oc.gp_Ax2(
        point(arc.center),
        new oc.gp_Dir(...(normal.map((c) => c * arc.turn) as [number, number, number])),
        new oc.gp_Dir(...direction),
      );
      const circle = new oc.gp_Circ(frame, size(out));
      const whole = size(minus(from, to)) <= MEET;
      return whole
        ? new oc.BRepBuilderAPI_MakeEdge(circle).Edge()
        : new oc.BRepBuilderAPI_MakeEdge(circle, 0, angleOf(segment)).Edge();
    };
    const wireOf = (segments: readonly Segment[]) => {
      const wire = new oc.BRepBuilderAPI_MakeWire();
      for (const segment of segments) wire.Add(oc.TopoDS.Edge(edgeOf(segment)));
      return wire.Wire();
    };
    const faces = shapes.map((shape): Shape => {
      const face = new oc.BRepBuilderAPI_MakeFace(plane, wireOf(around(shape)), true);
      if (shape.closed) face.Add(oc.TopoDS.Wire(wireOf(shape.sides[1]).Reversed()));
      return face.Face();
    });
    rejectCrossing(call, oc, faces, shapes);
    model.geometry = addBodies(
      oc,
      model.geometry,
      faces.map((shape) => ({ shape, bodyType: "SHEET" as const, createdBy: idOf(id) })),
    ).state;
    return undefined;
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;

/**
 * Stops where a wall runs over itself or another. Its flat shape is then not one simple outline, and
 * what Onshape makes of it isn't known.
 */
function rejectCrossing(
  call: BuiltinCall,
  oc: Oc,
  faces: readonly Shape[],
  shapes: readonly Band[],
) {
  const crossed = (): never =>
    call.unsupported(
      "This thin wall runs over itself or another one. What Onshape makes of that isn't known.",
    );
  for (const face of faces)
    if (!new oc.BRepCheck_Analyzer(face, true, false).IsValid()) return crossed();
  const segments = shapes.flatMap((shape) => [...shape.sides.flat(), ...endsOf(shape)]);
  for (const [index, a] of segments.entries())
    if (segments.slice(index + 1).some((b) => crosses(a, b))) return crossed();
  // One wall inside another, like a ring's two loops, is told by any point of it.
  if (
    shapes.some((one) =>
      shapes.some((other) => one !== other && isWithin(one.sides[0][0]!.from, other)),
    )
  )
    return crossed();
}

/** The square ends of an open wall: from its left side to its right where it starts, and back. */
function endsOf({ closed, sides: [right, left] }: Band): readonly Segment[] {
  if (closed) return [];
  return [
    { from: left[0]!.from, to: right[0]!.from, arc: null },
    { from: right.at(-1)!.to, to: left.at(-1)!.to, arc: null },
  ];
}
/** An open wall's whole outline, one way around. */
function around(band: Band): readonly Segment[] {
  const [right, left] = band.sides;
  const [start, end] = endsOf(band);
  return start && end ? [start, ...right, end, ...left.toReversed().map(turned)] : right;
}

/** Whether two segments share a point that isn't an end of both. */
function crosses(a: Segment, b: Segment): boolean {
  const meets = [a.from, a.to].some((p) => [b.from, b.to].some((q) => size(minus(p, q)) <= MEET));
  return places(a, b).some((at) => {
    const isEnd = [a.from, a.to, b.from, b.to].some((end) => size(minus(end, at)) < APART);
    return !(meets && isEnd) && holds(a, at) && holds(b, at);
  });
}
/** Whether a point on a segment's line or circle is on the segment itself, or right at its end. */
function holds(segment: Segment, at: Vec2): boolean {
  const { from, to, arc } = segment;
  if ([from, to].some((end) => size(minus(end, at)) < APART)) return true;
  if (!arc) {
    const along = dot(minus(at, from), unit(minus(to, from)));
    return along > 0 && along < size(minus(to, from));
  }
  if (size(minus(from, to)) <= MEET) return true;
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

/** Whether a point lies within a wall's flat shape, or in what a closed one goes around. */
function isWithin(at: Vec2, band: Band): boolean {
  // How often it's gone around, seen from the point.
  const turns = around(band).reduce((sum, segment) => {
    const steps = segment.arc ? 64 : 1;
    const [start, angle] = [
      segment.arc && minus(segment.from, segment.arc.center),
      angleOf(segment),
    ];
    const place = (step: number): Vec2 => {
      if (!segment.arc || !start) return step ? segment.to : segment.from;
      const by = (angle * segment.arc.turn * step) / steps;
      return plus(segment.arc.center, [
        start[0] * Math.cos(by) - start[1] * Math.sin(by),
        start[0] * Math.sin(by) + start[1] * Math.cos(by),
      ]);
    };
    let turn = sum;
    for (let step = 0; step < steps; step++) {
      const [p, q] = [minus(place(step), at), minus(place(step + 1), at)];
      turn += Math.atan2(cross(p, q), dot(p, q));
    }
    return turn;
  }, 0);
  return Math.abs(turns) > Math.PI;
}

/** A picked edge in the plane, the way it's drawn. */
function segmentOf(
  call: BuiltinCall,
  oc: Oc,
  { shape, sketch }: Entity,
  normal: Vec3,
  flat: (point: Vec3) => Vec2,
): Segment {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape));
  const kind = curveKind(curve);
  const [from, to] = [curve.FirstParameter(), curve.LastParameter()].map((t) =>
    flat(xyz(curve.Value(t))),
  ) as [Vec2, Vec2];
  if (kind === "Line") return { from, to, arc: null };
  if (kind !== "Circle")
    return call.unsupported("A thin wall of splines or ellipses is not supported locally yet.");
  if (sketch?.clockwise)
    return call.unsupported("Which way a clockwise arc runs in Onshape isn't known locally.");
  const circle = curve.Circle();
  const turn = dot3(xyz(circle.Axis().Direction()), normal) > 0 ? 1 : -1;
  return { from, to, arc: { center: flat(xyz(circle.Location())), turn } };
}
function startOf(oc: Oc, shape: Shape): Vec3 {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(shape));
  return xyz(curve.Value(curve.FirstParameter()));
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
