import { addBodies } from "../geometry/Model.ts";
import type { Oc, Shape } from "../geometry/occt.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import { untag } from "../runtime/Value.ts";
import { map } from "./args.ts";
import {
  angleOf,
  APART,
  chainsOf,
  cross,
  crosses,
  dot,
  edgeOf,
  flatAt,
  isCounterclockwise,
  isWhole,
  MEET,
  minus,
  plus,
  rightOf,
  SAME_WAY,
  segmentOf,
  size,
  startOf,
  turned,
  unit,
  wayAt,
  type Chain,
  type Segment,
  type Vec2,
} from "./chains.ts";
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

/** A wall's flat shape: what lies between two sides, right and left of its lines. */
interface Band {
  readonly closed: boolean;
  readonly sides: readonly [right: readonly Segment[], left: readonly Segment[]];
}

/** `chain` moved `by` to its right, or to its left where that's negative. */
function moved(
  call: BuiltinCall,
  { segments, closed }: Pick<Chain, "segments" | "closed">,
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

    const flat = flatAt(startOf(oc, first.shape), normal);
    const segments = edges.map((edge) => segmentOf(call, oc, edge, flat, "thin wall"));
    // Only a sketch's own curve is known to run the way it's drawn, not a region's or a part's edge.
    const drawn = new Set(
      segments.filter((_, i) => typeof edges[i]!.sketch?.entityId === "string"),
    );
    const shapes = chainsOf(call, segments, "thin wall").map((chain): Band => {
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
      new oc.gp_Ax3(
        new oc.gp_Pnt(...flat.raised([0, 0])),
        new oc.gp_Dir(...normal),
        new oc.gp_Dir(...flat.x),
      ),
    );
    const wireOf = (segments: readonly Segment[]) => {
      const wire = new oc.BRepBuilderAPI_MakeWire();
      for (const segment of segments) wire.Add(edgeOf(oc, flat, segment));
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
