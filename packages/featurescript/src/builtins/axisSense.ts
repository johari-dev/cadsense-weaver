import type { Entity, GeometryState, Origin } from "../geometry/Model.ts";
import { curveKind, subShapes, surfaceKind, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import { stateAfter, stateBefore, type ModelContext } from "../runtime/ModelContext.ts";
import { FsMap, untag } from "../runtime/Value.ts";
import type { BuiltinCall } from "../runtime/Interpreter.ts";
import { coneOf } from "./edges.ts";
import { interiorPoint, normalNear } from "./faceEdit.ts";
import { normalized, vector } from "./geometryArgs.ts";

/**
 * Which way Onshape takes the axis of a round edge or face. It decides which way a circular pattern
 * turns, so a part of a ring lands on the wrong side when it's off. Onshape doesn't document it; the
 * rules here fit 56 recorded axes (16 ways of making a round shape), and anything they don't cover
 * is null:
 *
 * - a sketch's circle: the sketch's normal; an extrude's rims: the profile edge's;
 * - a revolve's rims: against the axis it turned about;
 * - where a boolean took an extruded or turned wall through another body's flat face, joining the two
 *   or cutting with the wall's: the wall's profile edge's, or along the axis it turned about;
 * - an edge a fillet or chamfer made: the edge's it replaced;
 * - an extruded wall: against the extrude; a cone: the way it widens; both turned round in a cut;
 * - the wall of a hole its profile had, extruded the way the sketch faces: along the extrude.
 */
function axisSense(call: BuiltinCall, oc: Oc, model: ModelContext, entity: Entity): Vec3 | null {
  if (model.wasMoved(entity.id)) return null;
  const state = model.geometry;
  if (entity.type === "EDGE") return edgeSense(call, oc, state, model, entity.id);
  if (entity.type !== "FACE") return null;
  return faceSense(call, oc, state, model, entity);
}

/**
 * A part's, surface's or sketch region's cylinder, cone or circle, whose axis Onshape's kernel gives a
 * way. Only a curve by itself is known to run the way it was drawn.
 */
function isRoundOnFace(oc: Oc, entity: Entity): boolean {
  if (entity.bodyType === "WIRE" || entity.frame) return false;
  if (entity.type === "EDGE")
    return curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape))) === "Circle";
  return entity.type === "FACE";
}

/**
 * `direction`, along the axis of a line, a round edge or face or a mate connector, the way Onshape
 * has it: by {@link axisSense} where its rules say, otherwise either way (`ModelContext.isTurned`).
 */
export function roundAxis(
  call: BuiltinCall,
  oc: Oc,
  model: ModelContext,
  entity: Entity,
  direction: Vec3,
): Vec3 {
  const isCurve = entity.type === "EDGE" && entity.bodyType === "WIRE";
  if (isCurve && !model.knowsWay(entity))
    return model.isTurned(entity.id) ? negated(direction) : direction;
  if (!isRoundOnFace(oc, entity) && !entity.sketch?.clockwise) return direction;
  const sense = axisSense(call, oc, model, entity);
  // The rules say which of the axis's two ways; off the axis they don't apply after all.
  const along = sense?.reduce((sum, c, i) => sum + c * direction[i]!, 0) ?? 0;
  if (sense && Math.abs(Math.abs(along) - 1) < 1e-9) return sense;
  return model.isTurned(entity.id) ? negated(direction) : direction;
}

const negated = ([x, y, z]: Vec3): Vec3 => [-x, -y, -z];

/** The direction an operation was given, by its definition's field; null when it's gone. */
function givenDirection(
  call: BuiltinCall,
  model: ModelContext,
  origin: Origin,
  builtin: string,
  field: "axis" | "direction",
): Vec3 | null {
  // A pattern instance is moved after it's made, so what it was given isn't where it points.
  if (model.isPatternInstance(origin.operation)) return null;
  const record = model.operation(origin.operation);
  if (record?.builtin !== builtin) return null;
  const definition = untag(record.definition);
  const value = definition instanceof FsMap ? untag(definition.getField(field)) : undefined;
  const direction =
    field === "axis" && value instanceof FsMap ? untag(value.getField("direction")) : value;
  return direction === undefined ? null : normalized(vector(call, direction, 3, field));
}

function edgeSense(
  call: BuiltinCall,
  oc: Oc,
  state: GeometryState,
  model: ModelContext,
  id: string,
): Vec3 | null {
  const origin = state.origins.get(id)?.at(-1);
  if (!origin) {
    // A sketch's own curve is drawn about the sketch's normal.
    const entity = state.entities.get(id);
    if (entity?.type !== "EDGE" || typeof entity.sketch?.entityId !== "string") return null;
    if (entity.sketch.clockwise) return null;
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(entity.shape));
    return curveKind(curve) === "Circle" ? xyz(curve.Circle().Axis().Direction()) : null;
  }
  const [from, other] = origin.from;
  switch (origin.kind) {
    case "IMPRINT":
      return other === undefined && from ? edgeSense(call, oc, state, model, from) : null;
    case "START":
    case "END":
      // A revolve turned its ends' rims away from the profile's edge.
      return from &&
        model.operation(origin.operation)?.builtin === "opExtrude" &&
        !model.isPatternInstance(origin.operation)
        ? edgeSense(call, oc, state, model, from)
        : null;
    case "SWEPT": {
      const axis = givenDirection(call, model, origin, "opRevolve", "axis");
      return axis && negated(axis);
    }
    case "INTERSECT": {
      const sides = origin.from.map((face) => state.origins.get(face)?.[0]);
      const blend = sides.find((side) => side?.kind === "BLEND");
      if (blend)
        // Only as the fillet or chamfer left it, not where something cut its face since.
        return blend.from.length === 1 && blend.operation.join(".") === origin.operation.join(".")
          ? edgeSense(call, oc, state, model, blend.from[0]!)
          : null;
      // Only a wall through another body's flat face: either's when joined, the tool's in a cut.
      const walls = origin.from.filter((face) => isRound(oc, state.entities.get(face)));
      const [wall] = walls;
      const through = origin.from.find((face) => face !== wall);
      if (!wall || walls.length > 1 || !through) return null;
      const [before, after] = [
        stateBefore(state, origin.operation),
        stateAfter(state, origin.operation),
      ];
      if (!before || !after) return null;
      const [mine, theirs] = [earlier(state, wall, before), earlier(state, through, before)];
      const flat =
        theirs && surfaceKind(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(theirs.shape), true));
      if (!mine || !theirs || flat !== "Plane") return null;
      const definition = untag(model.operation(origin.operation)?.definition);
      const operation =
        definition instanceof FsMap ? untag(definition.getField("operationType")) : undefined;
      const took =
        operation === "UNION" || (operation === "SUBTRACTION" && !after.entities.has(mine.body));
      if (mine.body === theirs.body || !took) return null;
      const made = state.origins.get(wall)?.[0];
      if (made?.kind !== "SWEPT") return null;
      const turned = givenDirection(call, model, made, "opRevolve", "axis");
      if (turned) return turned;
      const [profile, more] = made.from;
      return profile &&
        more === undefined &&
        model.operation(made.operation)?.builtin === "opExtrude" &&
        !model.isPatternInstance(made.operation)
        ? edgeSense(call, oc, state, model, profile)
        : null;
    }
    default:
      return null;
  }
}

const isRound = (oc: Oc, face: Entity | undefined) =>
  face !== undefined &&
  ["Cylinder", "Cone"].includes(
    surfaceKind(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face.shape), true)),
  );

/**
 * The way of a face's axis: of every wall that merged into it, or that goes on from it and would have
 * merged in Onshape. Null where they don't agree.
 */
function faceSense(
  call: BuiltinCall,
  oc: Oc,
  state: GeometryState,
  model: ModelContext,
  face: Entity,
): Vec3 | null {
  const sense = wallSense(call, oc, state, model, face, face.id);
  const pieces = [face.id, ...carriedOn(oc, state, face)];
  const others = pieces.flatMap((id) => [
    ...(id === face.id ? [] : [id]),
    ...[...ancestors(state, id)].filter(
      (from) => state.origins.has(from) || !state.continued.get(from)?.length,
    ),
  ]);
  const agrees = (id: string) => {
    const other = wallSense(call, oc, state, model, face, id);
    return sense && other && sense.reduce((sum, c, i) => sum + c * other[i]!, 0) > 0;
  };
  return others.every(agrees) ? sense : null;
}
/** Faces of the same body on the same cylinder that share an edge with `face`. */
function carriedOn(oc: Oc, state: GeometryState, face: Entity): string[] {
  const cylinder = (shape: Shape) => {
    const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
    return surfaceKind(surface) === "Cylinder" ? surface.Cylinder() : null;
  };
  const own = cylinder(face.shape);
  if (!own) return [];
  const edges = subShapes(oc, face.shape, "EDGE");
  return [...state.entities.values()].flatMap(({ id, type, body, shape }) => {
    if (type !== "FACE" || body !== face.body || id === face.id) return [];
    const other = cylinder(shape);
    return other &&
      Math.abs(other.Radius() - own.Radius()) < ON_CYLINDER &&
      [other.Axis(), other.Axis().Reversed()].some((axis) =>
        own.Axis().IsCoaxial(axis, ON_CYLINDER, ON_CYLINDER),
      ) &&
      subShapes(oc, shape, "EDGE").some((edge) => edges.some((one) => one.IsSame(edge)))
      ? [id]
      : [];
  });
}
/** How near two cylinders are to be one, in meters and radians. */
const ON_CYLINDER = 1e-8;
/** Every entity `id` came from as the same thing going on. */
function ancestors(state: GeometryState, id: string): Set<string> {
  const found = new Set(state.continued.get(id));
  for (const one of found) for (const from of state.continued.get(one) ?? []) found.add(from);
  found.delete(id);
  return found;
}

/** The way of `face`'s axis, going by how `id` was made, a wall that it is or came from. */
function wallSense(
  call: BuiltinCall,
  oc: Oc,
  state: GeometryState,
  model: ModelContext,
  face: Entity,
  id: string,
): Vec3 | null {
  const origin = state.origins.get(id)?.[0];
  if (!origin || (origin.kind !== "SWEPT" && origin.kind !== "BLEND")) return null;
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face.shape), true);
  const kind = surfaceKind(surface);
  const cone = kind === "Cone" ? coneOf(oc, face.shape) : null;
  const uncut =
    cone?.z ??
    ((direction) => direction && negated(direction))(
      kind === "Cylinder" ? givenDirection(call, model, origin, "opExtrude", "direction") : null,
    );
  const made = stateAfter(state, origin.operation);
  const whole = made && earlier(state, id, made);
  if (!uncut || whole?.bodyType !== "SOLID") return null;
  const at = cone?.apex ?? xyz(surface.Cylinder().Location());
  /** Whether the face is seen from outside, as a post's is; null when that can't be told. */
  const outside = (shape: Shape): boolean | null => {
    const inside = interiorPoint(oc, shape);
    if (!inside) return null;
    const along = inside.reduce((sum, c, i) => sum + (c - at[i]!) * uncut[i]!, 0);
    const { normal } = normalNear(oc, shape, inside);
    return normal.reduce((sum, n, i) => sum + n * (inside[i]! - at[i]! - along * uncut[i]!), 0) > 0;
  };
  const [then, now] = [outside(whole.shape), outside(face.shape)];
  if (then === null || now === null) return null;
  if (then) return now ? uncut : negated(uncut);
  // A hole from the start: recorded for an extruded profile's, and there only the way it's drawn.
  const [edge] = origin.from;
  const drawn = kind === "Cylinder" && edge ? edgeSense(call, oc, state, model, edge) : null;
  const way = negated(uncut);
  return !now && drawn && drawn.reduce((sum, c, i) => sum + c * way[i]!, 0) > 0 ? way : null;
}

/** The entity of `then`, an earlier state, that face or edge `id` is or came from. */
function earlier(state: GeometryState, id: string, then: GeometryState): Entity | null {
  const seen = new Set<string>();
  const queue = [id];
  while (queue.length) {
    const next = queue.shift()!;
    const found = then.entities.get(next);
    if (found) return found;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(state.continued.get(next) ?? []));
  }
  return null;
}
