import { addBodies } from "../geometry/Model.ts";
import type { Shape } from "../geometry/occt.ts";
import { distance } from "../geometry/Query.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import { untag } from "../runtime/Value.ts";
import { map } from "./args.ts";
import {
  APART,
  chainsOf,
  cross,
  dot,
  edgeOf,
  flatAt,
  isCounterclockwise,
  meets,
  minus,
  plus,
  rightOf,
  runsOver,
  SAME_WAY,
  segmentOf,
  size,
  startOf,
  turned,
  wayAt,
  type Chain,
  type Segment,
  type Vec2,
} from "./chains.ts";
import {
  idOf,
  isFacingKnown,
  isOrdered,
  kernel,
  magnitude,
  normalized,
  resolve,
  vector,
} from "./geometryArgs.ts";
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
    // Too short to tell from none, or from a whole circle.
    if (arc && !arc.whole && size(minus(from, to)) < APART) return tooThick();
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
    // Two nearly straight lines meet far from where they're drawn when their ends are a hair apart.
    if (size(minus(a.to, b.from)) > APART * Math.abs(cross(into, out)))
      return call.unsupported(
        "Two lines of this thin wall nearly meet, and nearly run on straight. Where Onshape has their corner isn't known; draw them to the same point.",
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
    if (!isFacingKnown(call, model, oc, definition.getField("edges")))
      return call.unsupported(
        "This pick finds lines of sketches that face opposite ways, and which one Onshape goes by isn't known. Pick them one by one, the one that says the way first.",
      );
    // All a sketch drew, picked at once, goes by the first it drew, as recorded.
    const ordered = isOrdered(call, model, oc, definition.getField("edges"), { drawn: true });
    const shapes = chainsOf(call, segments, "thin wall").map((chain): Band => {
      const oneSided = !chain.closed && right !== left;
      if (oneSided && !drawn.has(chain.first))
        return call.unsupported(
          "Which side of this edge Onshape puts a thin wall's thickness on isn't known. Pick a line drawn in the sketch.",
        );
      if (oneSided && chain.mixed && !ordered)
        return call.unsupported(
          "This pick finds lines drawn both ways, and which one Onshape goes by isn't known. Pick them one by one, the one that says the side first.",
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
    /** What a wall's outline goes around: for a closed one that's more than the wall. */
    const filled = shapes.map((shape) =>
      new oc.BRepBuilderAPI_MakeFace(plane, wireOf(around(shape)), true).Face(),
    );
    const isApart = (one: Shape, other: Shape) => {
      const between = distance(oc, one, other);
      return Number.isFinite(between) && between >= APART;
    };
    // The shape is then not one simple outline each, and what Onshape makes of that isn't known.
    if (
      shapes.some(isTangled) ||
      filled.some((one, i) => filled.slice(i + 1).some((other) => !isApart(one, other)))
    )
      return call.unsupported(
        "This thin wall runs over or into itself or another one. What Onshape makes of that isn't known.",
      );
    const faces = shapes.map((shape, i): Shape => {
      if (!shape.closed) return filled[i]!;
      const face = new oc.BRepBuilderAPI_MakeFace(filled[i]!);
      face.Add(oc.TopoDS.Wire(wireOf(shape.sides[1]).Reversed()));
      return face.Face();
    });
    model.geometry = addBodies(
      oc,
      model.geometry,
      faces.map((shape) => ({ shape, bodyType: "SHEET" as const, createdBy: idOf(id) })),
    ).state;
    return undefined;
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;

/** Whether a wall's flat shape runs over or touches itself. */
const isTangled = (band: Band) => {
  const [right, left] = band.sides;
  if (!band.closed) return runsOver(around(band), true);
  return (
    runsOver(right, true) ||
    runsOver(left, true) ||
    right.some((a) => left.some((b) => meets(a, b)))
  );
};

/** The square ends of an open wall: from its left side to its right where it starts, and back. */
function endsOf({ closed, sides: [right, left] }: Band): readonly Segment[] {
  if (closed) return [];
  return [
    { from: left[0]!.from, to: right[0]!.from, arc: null },
    { from: right.at(-1)!.to, to: left.at(-1)!.to, arc: null },
  ];
}
/** An open wall's whole outline, or a closed one's outer side, one way around. */
function around(band: Band): readonly Segment[] {
  const [right, left] = band.sides;
  const [start, end] = endsOf(band);
  return start && end ? [start, ...right, end, ...left.toReversed().map(turned)] : right;
}
