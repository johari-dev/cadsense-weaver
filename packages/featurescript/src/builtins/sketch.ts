import {
  addSketch,
  crossingItself,
  degenerate,
  describe,
  DIMENSION_TYPES,
  GEOMETRIC_CONSTRAINT_TYPES,
  edgeOf,
  isFree,
  MOST_DEGREE,
  PATTERN_TYPES,
  Sketch,
  withGuess,
  type SketchConstraint,
  type SketchEntity,
  type SketchPlane,
  type SketchRef,
  type Vec2,
} from "../geometry/Sketch.ts";
import { checkConstraint, solveConstraints, type SketchMove } from "../geometry/SketchSolver.ts";
import type { Entity } from "../geometry/Model.ts";
import { seamCuts } from "../geometry/Query.ts";
import { curveKind, ShapeSet, subShapes, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { BuiltinCall, BuiltinImpl } from "../runtime/Interpreter.ts";
import type { ModelContext } from "../runtime/ModelContext.ts";
import { FsBuiltin, FsMap, untag, type FsValue } from "../runtime/Value.ts";
import { array, map, number } from "./args.ts";
import { idOf, kernel, magnitude, normalized, resolve, vector } from "./geometryArgs.ts";
import {
  gap,
  piercings,
  follows,
  projected,
  projectedEnds,
  sections,
  type Drawn,
} from "./sketchReferences.ts";
import { movedFrame, toTrsf } from "./operations.ts";
import { regenError, stdPlane } from "./std.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

/** std's `TOLERANCE.zeroLength`, meters. */
const ZERO_LENGTH = 1e-8;

interface SketchHandle {
  readonly sketch: Sketch;
  readonly model: ModelContext;
}
const sketchOf = (call: BuiltinCall, value: FsValue): SketchHandle => {
  const v = untag(value);
  if (!(v instanceof FsBuiltin) || !(v.native as SketchHandle | undefined)?.sketch)
    return call.fail("Expected a Sketch.");
  const handle = v.native as SketchHandle;
  if (handle.sketch.solved) return call.fail("This sketch is already solved.");
  return handle;
};
const sketchPlane = (call: BuiltinCall, plane: FsValue): SketchPlane => {
  const p = map(call, plane, "sketchPlane");
  return {
    origin: vector(call, p.getField("origin"), 3, "sketchPlane.origin"),
    normal: normalized(vector(call, p.getField("normal"), 3, "sketchPlane.normal")),
    x: normalized(vector(call, p.getField("x"), 3, "sketchPlane.x")),
  };
};
const movedPlane = (
  oc: Oc,
  move: ReturnType<typeof toTrsf>,
  { origin, normal, x }: SketchPlane,
): SketchPlane => {
  const moved = movedFrame(oc, move, { origin, xAxis: x, zAxis: normal });
  return { origin: moved.origin, normal: moved.zAxis, x: moved.xAxis };
};

/**
 * An `sk*` entity builtin: `build` reads the definition (lengths with or without units) into an
 * entity, and the builtin returns the ids std documents for it, e.g. `{ startId, endId }`.
 */
const sketchEntity =
  (
    build: (
      call: BuiltinCall,
      value: FsMap,
    ) => DistributiveOmit<SketchEntity, "id" | "construction">,
  ): BuiltinImpl =>
  ([sketch, id, value], call) => {
    const { sketch: target } = sketchOf(call, sketch);
    const definition = map(call, value, "value");
    /** Said by the replay of a spline, about its own points. */
    const shapes = untag(definition.getField("replayedShapes"));
    const entity: SketchEntity = {
      ...build(call, definition),
      id: String(untag(id)),
      construction: untag(definition.getField("construction")) === true,
      ...(shapes !== undefined && { shapes: String(shapes) }),
      // Said by the replay too; std's calls have no way to.
      ...(untag(definition.getField("replayedClockwise")) === true && { clockwise: true }),
    };
    // What refers to a name two things have would find one or the other.
    if (target.names(entity.id) || target.isNamedBy(entity))
      return call.unsupported(twoNamed(entity.id));
    target.entities.push(entity);
    const named = (part: string) => `${entity.id}.${part}`;
    switch (entity.kind) {
      case "point":
        return FsMap.fromEntries([["pointId", entity.id]]);
      case "line":
      case "arc":
      case "ellipticalArc":
        return FsMap.fromEntries([
          ["startId", named("start")],
          ["endId", named("end")],
        ]);
      case "circle":
      case "ellipse":
        return FsMap.fromEntries([["centerId", named("center")]]);
      default:
        return undefined;
    }
  };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * A 2D position, or the origin when the definition leaves it out. Points, lines, circles and
 * ellipses may be drawn empty (std allows it, for initial-guess data) and placed by
 * `skSetInitialGuess` or sized by constraints; one left degenerate fails when the sketch solves.
 */
const position = (call: BuiltinCall, value: FsMap, field: string): Vec2 => {
  const given = value.getField(field);
  return given === undefined ? [0, 0] : vector(call, given, 2, field);
};
const optional = (call: BuiltinCall, value: FsMap, field: string, fallback: number) => {
  const given = value.getField(field);
  return given === undefined ? fallback : magnitude(call, given, field);
};
const points = (call: BuiltinCall, value: FsMap, field: string): Vec2[] =>
  [...array(call, value.getField(field), field)].map((point, i) =>
    vector(call, point, 2, `${field}[${i}]`),
  );

/** An ellipse's center, unit major axis and radii; std accepts the axis as a direction or a point. */
function ellipseOf(call: BuiltinCall, value: FsMap) {
  const [x, y] =
    value.getField("majorAxis") === undefined ? [1, 0] : position(call, value, "majorAxis");
  const length = Math.hypot(x, y);
  if (length === 0) return regenError(call, "SKETCH_ELLIPSE_ZERO_AXIS");
  return {
    center: position(call, value, "center"),
    majorAxis: [x / length, y / length] as const,
    majorRadius: optional(call, value, "majorRadius", 0),
    minorRadius: optional(call, value, "minorRadius", 0),
  };
}

/** Whether a name is an entity's own, or could be one of its points'. */
const isNameIn = (name: string, entity: string) => name === entity || name.startsWith(`${entity}.`);
const twoNamed = (id: string) =>
  `Two things in a sketch have the name ${id}, or that of one of its points. Give one another.`;

const UNPLACED_SPLINE = {
  kind: "spline",
  degree: 1,
  poles: [],
  knots: [],
  from: 0,
  to: 0,
} as const;

/** A fit spline's points, parameters and end derivatives, checked the way std's docs describe. */
function fitSplineOf(call: BuiltinCall, value: FsMap) {
  const through = points(call, value, "points");
  const [first, last] = [through[0]!, through.at(-1)!];
  const closed =
    through.length > 2 && Math.hypot(first[0] - last[0], first[1] - last[1]) < ZERO_LENGTH;
  if (closed && through.length < 4) return regenError(call, "SKETCH_SPLINE_TOO_FEW_POINTS");
  const given = value.getField("parameters");
  if (given !== undefined && closed)
    return call.unsupported(
      "skFitSpline parameters on a closed spline are not supported locally yet.",
    );
  const parameters =
    given === undefined
      ? null
      : [...array(call, given, "parameters")].map((t, i) => number(call, t, `parameters[${i}]`));
  if (parameters && parameters.length !== through.length)
    return call.fail("skFitSpline needs one parameter per point.");
  // std: the end derivatives are "Ignored if spline is closed."
  const derivative = (field: string) =>
    closed || value.getField(field) === undefined ? null : position(call, value, field);
  return {
    kind: "fitSpline" as const,
    points: through,
    parameters,
    startDerivative: derivative("startDerivative"),
    endDerivative: derivative("endDerivative"),
  };
}

/**
 * The arc through three points, stored counterclockwise as Onshape does: a clockwise arc's
 * `start` and `end` swap, so `"arc.start"` names the drawn end. Collinear points make no arc.
 */
function arcThrough(call: BuiltinCall, start: Vec2, mid: Vec2, end: Vec2) {
  const [[ax, ay], [bx, by], [cx, cy]] = [start, mid, end];
  const turn = (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
  if (Math.abs(turn) <= ZERO_LENGTH * Math.hypot(cx - ax, cy - ay))
    return regenError(call, "SKETCH_ARC_FAILED");
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  const [a2, b2, c2] = [ax * ax + ay * ay, bx * bx + by * by, cx * cx + cy * cy];
  const center: Vec2 = [
    (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d,
    (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d,
  ];
  const radius = Math.hypot(ax - center[0], ay - center[1]);
  return turn > 0
    ? { kind: "arc" as const, center, radius, start, end }
    : { kind: "arc" as const, center, radius, start: end, end: start, swapped: true };
}

/**
 * The plane of the sketch that made `entity`; null if no sketch did. A sketch entity whose shape
 * changed since (a transformed copy) stops the run: Onshape moves the plane with it, and we don't.
 */
export function ownerPlane(
  call: BuiltinCall,
  model: ModelContext,
  entity: Entity,
): SketchPlane | null {
  const plane = model.sketchPlane(entity.shape);
  if (plane) return plane;
  if (entity.sketch)
    return call.unsupported(
      "evOwnerSketchPlane on sketch geometry that has moved since its sketch was solved is not supported locally yet.",
    );
  return null;
}

/**
 * The edges, by entity id, of the face a sketch is drawn on, and where only OpenCascade ends one; none
 * on a plane. Onshape draws them in for a part's face, a surface and another sketch's region alike,
 * and makes regions of the face's holes too, as recorded.
 */
function outlineOf(
  oc: Oc,
  model: ModelContext,
  on: readonly Entity[],
): Pick<Sketch, "outline" | "cuts" | "onRegion"> {
  const outline = new Map<string, Shape>();
  for (const face of on) {
    if (face.type !== "FACE" || face.construction) continue;
    const edges = new ShapeSet<true>(oc);
    for (const edge of subShapes(oc, face.shape, "EDGE")) edges.set(edge, true);
    for (const entity of model.geometry.entities.values())
      if (entity.type === "EDGE" && entity.body === face.body && edges.has(entity.shape))
        outline.set(entity.id, entity.shape);
  }
  const faces = on.filter(({ type, construction }) => type === "FACE" && !construction);
  const cuts = faces.flatMap((face) => {
    const body = model.geometry.entities.get(face.body);
    const curved = [...outline.values()].some(
      (edge) => curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge))) !== "Line",
    );
    if (!body || !curved) return [];
    const seams = seamCuts(oc, body, true);
    return subShapes(oc, face.shape, "VERTEX")
      .filter((vertex) => seams.has(vertex))
      .map((vertex) => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex))));
  });
  return { outline, cuts, onRegion: faces.some(({ sketch }) => sketch !== null) };
}

/** Planes that are the same plane, whichever way their normals and axes point. */
function coplanar(p: SketchPlane, q: SketchPlane): boolean {
  const [a, b] = [p.normal, q.normal];
  const turned = Math.hypot(
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  );
  const offset = [0, 1, 2].reduce((sum, i) => sum + (q.origin[i]! - p.origin[i]!) * a[i]!, 0);
  return turned < 1e-9 && Math.abs(offset) < ZERO_LENGTH;
}

/** Records the plane of a just-solved sketch for every entity it added. */
function recordOwnerPlane(
  oc: Oc,
  model: ModelContext,
  before: ReadonlyMap<string, Entity>,
  plane: SketchPlane,
  moves: readonly SketchMove[],
) {
  const drawn = new ShapeSet<true>(oc);
  for (const [id, entity] of model.geometry.entities)
    if (!before.has(id)) drawn.set(entity.shape, true);
  model.addSketch(plane, drawn, moves);
}

/** What a constraint on one thing leaves open. */
const ALONE = {
  second: null,
  mirror: null,
  direction: "MINIMUM",
  alignment: "UNSPECIFIED",
} as const;
const DIRECTIONS = ["MINIMUM", "HORIZONTAL", "VERTICAL"] as const;
const ALIGNMENTS = ["UNSPECIFIED", "ALIGNED", "ANTI_ALIGNED"] as const;
/** Constraint fields holding what it relates, first and second; others stop the run. */
const FIRST = ["localFirst", "localEntity1", "localOffset", "localCurve", "localEntity"] as const;
const SECOND = ["localSecond", "localEntity2", "localMaster"] as const;
const EXTERNAL_FIRST = ["externalFirst", "externalEntity1"] as const;
const EXTERNAL_SECOND = [
  "externalSecond",
  "externalEntity2",
  "externalVertex",
  "externalEdge",
  "externalFace",
  "externalMaster",
] as const;
const REFERENCE_FIELDS: readonly string[] = [
  ...FIRST,
  ...SECOND,
  ...EXTERNAL_FIRST,
  ...EXTERNAL_SECOND,
  "localMirror",
  "localMidpoint",
  "localSecondOffset",
  // The edge an `externalVertex` ends; the vertex says it all.
  "externalVertexEdge",
];

/** The one outside entity a constraint refers to. */
function outsideEntity(call: BuiltinCall, { sketch, model }: SketchHandle, query: FsValue): Entity {
  if (sketch.repeated)
    return call.unsupported(
      "Repeating a sketch held to outside geometry in a pattern is not supported locally yet.",
    );
  const [entity, ...others] = resolve(call, model, model.oc!, query);
  if (!entity) return regenError(call, "SKETCH_MISSING_ENTITY");
  if (others.length)
    return call.unsupported(
      "A sketch constraint on several outside entities is not supported locally yet.",
    );
  return entity;
}

/** How far a reference may be from the drawing and still be the one it was drawn to, in meters. */
const ON_DRAWING = 1e-7;

/**
 * What a constraint's reference to outside geometry is in the sketch, added to its `externals`.
 * `drawn` is the sketch's side of the constraint: where a reference could mean several things (an
 * edge's two ends, the two sides of a cylinder), it's the one the sketch was drawn on, and the run
 * stops when it was drawn on none.
 */
function externalRef(
  call: BuiltinCall,
  handle: SketchHandle,
  type: string,
  query: FsValue,
  drawn: SketchRef | null,
): SketchRef {
  const { sketch, model } = handle;
  const oc = model.oc!;
  const entity = outsideEntity(call, handle, query);
  const own = sketch.entities.find((candidate) => candidate.id === drawn?.entity) ?? null;
  const point = own && drawn ? partOf(own, drawn.part) : null;
  const nearestOf = (choices: readonly Drawn[]): Drawn => {
    const target: SketchEntity | Drawn | null = point ? { kind: "point", position: point } : own;
    const [first] = choices;
    if (choices.length === 1) return first!;
    const on = choices.filter((choice) => target && gap(choice, target) < ON_DRAWING);
    return on.length === 1
      ? on[0]!
      : call.unsupported(
          `A sketch ${type} constraint could mean ${choices.length} places on the outside geometry, and the sketch isn't drawn on one of them.`,
        );
  };
  const asPoints = (positions: readonly Vec2[] | null) =>
    positions?.length
      ? nearestOf(positions.map((position) => ({ kind: "point" as const, position })))
      : null;
  const seen =
    type === "PIERCE"
      ? asPoints(piercings(oc, sketch.plane, entity))
      : type === "INTERSECTED"
        ? ((cuts) => cuts && nearestOf(cuts))(sections(oc, sketch.plane, entity))
        : type === "PROJECTED" && point && entity.type === "EDGE"
          ? asPoints(projectedEnds(oc, sketch.plane, entity))
          : projected(oc, sketch.plane, entity);
  if (!seen)
    return call.unsupported(
      `A sketch ${type} constraint on this outside ${entity.type.toLowerCase()} is not supported locally yet.`,
    );
  const id = `external ${sketch.externals.length}`;
  if (sketch.entities.some((entity) => isNameIn(entity.id, id)))
    return call.unsupported(twoNamed(id));
  sketch.externals.push({ ...seen, id, construction: true });
  sketch.constraints.push({
    id,
    type: "FIX",
    first: { entity: id, part: null },
    ...ALONE,
  });
  return { entity: id, part: null };
}
/** Where a sketch point is drawn: a point entity, or the named end or center of a curve. */
function partOf(entity: SketchEntity, part: SketchRef["part"]): Vec2 | null {
  if (entity.kind === "point") return entity.position;
  if (part === "start" && "start" in entity) return entity.start;
  if (part === "end" && "end" in entity) return entity.end;
  return part === "center" && "center" in entity ? entity.center : null;
}

/** Types that relate a sketch curve or point to outside geometry it lies on. */
const LIES_ON: readonly string[] = ["PROJECTED", "PIERCE", "INTERSECTED"];

/** What else a sketch pattern names besides its copies. */
const PATTERN_FIELDS = {
  CIRCULAR_PATTERN: ["localPivot"],
  LINEAR_PATTERN: ["localDirection1", "localDirection2"],
} satisfies Record<(typeof PATTERN_TYPES)[number], readonly string[]>;

/**
 * Reads a sketch pattern: `localInstance<thing>,<step>` for a circular one and
 * `localInstance<thing>,<step>,<step>` for a linear one name each copy of each thing. A deleted one's
 * name is empty.
 */
function patternOf(
  call: BuiltinCall,
  { sketch }: SketchHandle,
  id: string,
  type: (typeof PATTERN_TYPES)[number],
  definition: FsMap,
): SketchConstraint | null {
  const named = (field: string) => {
    const name = untag(definition.getField(field));
    if (name === undefined || name === "") return null;
    if (typeof name !== "string")
      return call.unsupported(`The sketch pattern field ${field} has to be a name.`);
    return (
      sketch.ref(name) ??
      call.unsupported(
        `A sketch pattern of ${name}, which isn't there, is not supported locally yet.`,
      )
    );
  };
  const isPlain = ["alignment", "direction"].every((field) => !definition.getField(field));
  if (!isPlain)
    return call.unsupported("A sketch pattern with an alignment is not supported locally yet.");
  // How many of its copies each thing names, the deleted ones among them.
  const listed = new Map<string, number>();
  const things = new Map<
    number,
    { readonly at: readonly [number, number]; readonly ref: SketchRef }[]
  >();
  const most: [number, number] = [0, 0];
  for (const [key] of definition.entries()) {
    const field = String(untag(key));
    const found = /^localInstance(0|[1-9]\d*),(0|[1-9]\d*)(?:,(0|[1-9]\d*))?$/.exec(field);
    if (!found) {
      if (
        /^(local|external)/.test(field) &&
        !(PATTERN_FIELDS[type] as readonly string[]).includes(field)
      )
        return call.unsupported(`The sketch pattern field ${field} is not supported locally yet.`);
      continue;
    }
    if ((found[3] === undefined) !== (type === "CIRCULAR_PATTERN"))
      return call.unsupported(
        `The sketch pattern field ${field} is not supported locally yet for a ${type}.`,
      );
    const at = [Number(found[2]), Number(found[3] ?? 0)] as const;
    [most[0], most[1]] = [Math.max(most[0], at[0]), Math.max(most[1], at[1])];
    listed.set(found[1]!, (listed.get(found[1]!) ?? 0) + 1);
    const ref = named(field);
    if (ref) things.set(Number(found[1]), [...(things.get(Number(found[1])) ?? []), { at, ref }]);
  }
  // The copies are entities of their own, so another number of them would have to be drawn anew.
  const counts = ["patternc1", "patternc2"].map((field, i) => {
    const count = untag(definition.getField(field));
    if (count === undefined) return most[i]! + 1;
    return typeof count === "number"
      ? count
      : call.unsupported(`The sketch pattern field ${field} has to be a plain number.`);
  });
  if (
    counts.some((count, i) => count !== most[i]! + 1 && !(i === 1 && type === "CIRCULAR_PATTERN"))
  )
    return call.unsupported(
      "A sketch pattern with another number of copies than are drawn is not supported locally yet.",
    );
  const each = (most[0] + 1) * (most[1] + 1);
  const number = untag(definition.getField("patterng")) ?? listed.size;
  if (number !== listed.size || [...listed.values()].some((names) => names !== each))
    return call.unsupported(
      "A sketch pattern that doesn't list every copy of everything in it is not supported locally yet.",
    );
  // All its copies were deleted.
  if ([...things.values()].every((all) => all.length < 2)) return null;
  const copies = [...things.values()].flatMap((all) => {
    const [first, ...others] = all.sort((p, q) => p.at[0] - q.at[0] || p.at[1] - q.at[1]);
    return others.map(({ at, ref }) => ({
      of: first!.ref,
      is: ref,
      steps: [at[0] - first!.at[0], at[1] - first!.at[1]] as const,
    }));
  });
  const rest = {
    id,
    copies,
    first: null,
    second: null,
    mirror: null,
    direction: "MINIMUM",
    alignment: "UNSPECIFIED",
  } as const;
  if (type === "LINEAR_PATTERN")
    return { ...rest, type, ways: [named("localDirection1"), named("localDirection2")] };
  const pivot = named("localPivot");
  if (!pivot)
    return call.unsupported("A sketch pattern without a pivot is not supported locally yet.");
  const open = untag(definition.getField("openPattern"));
  if (typeof open !== "boolean")
    return call.unsupported(
      "A sketch pattern that doesn't say whether it's open is not supported locally yet.",
    );
  return { ...rest, type, pivot, open, count: counts[0]! };
}

/**
 * Reads an `skConstraint` definition, resolving its references against the sketch's entities and
 * the model, and narrowing its type to one the solver handles. Null for one that says no more than
 * what's drawn.
 */
function constraintOf(
  call: BuiltinCall,
  handle: SketchHandle,
  id: string,
  definition: FsMap,
): SketchConstraint | null {
  const { sketch } = handle;
  const given = String(untag(definition.getField("constraintType")));
  const pattern = PATTERN_TYPES.find((known) => known === given);
  if (pattern) return patternOf(call, handle, id, pattern, definition);
  // Such a dimension only shows a size the others give.
  const sized = [...DIMENSION_TYPES, "ANGLE", "CENTERLINE_DIMENSION"].includes(given);
  const driven = untag(definition.getField("driven"));
  if (sized && driven !== undefined && typeof driven !== "boolean")
    return call.unsupported(
      "A sketch dimension whose driven isn't true or false is not supported locally yet.",
    );
  if (sized && driven) return null;
  for (const [key] of definition.entries()) {
    const name = String(untag(key));
    if (/^(local|external)/.test(name) && !REFERENCE_FIELDS.includes(name))
      return call.unsupported(`The sketch constraint field ${name} is not supported locally yet.`);
  }
  // What each side of it is may be said once. A double offset has two originals, counted below.
  const isDouble = given === "OFFSET" && definition.getField("localSecondOffset") !== undefined;
  const saidOnce = [
    [...FIRST, ...EXTERNAL_FIRST],
    isDouble ? ["localMaster", "externalMaster"] : [...SECOND, ...EXTERNAL_SECOND],
    isDouble ? ["localSecond", "externalSecond"] : [],
  ];
  for (const fields of saidOnce) {
    const said = fields.filter((field) => definition.getField(field) !== undefined);
    if (said.length > 1)
      return call.unsupported(
        `A sketch constraint with both ${said.slice(0, 2).join(" and ")} is not supported locally yet.`,
      );
  }
  const stray = [...SECOND, ...EXTERNAL_SECOND].find(
    (field) =>
      isDouble && !/Master$|Second$/.test(field) && definition.getField(field) !== undefined,
  );
  if (stray)
    return call.unsupported(`A double sketch offset with ${stray} is not supported locally yet.`);
  const ref = (field: string) => {
    const name = untag(definition.getField(field));
    if (name === undefined) return null;
    const found = sketch.ref(String(name));
    if (found) return found;
    const curve = sketch.entities.find(
      (entity) => isFree(entity) && String(name).startsWith(`${entity.id}.`),
    );
    if (curve)
      return call.unsupported(
        `A sketch constraint on ${String(name)}, which shapes ${curve.id} (${describe(curve)}), is not supported locally yet.`,
      );
    return regenError(call, "SKETCH_MISSING_ENTITY");
  };
  const anyOf = (fields: readonly string[]) =>
    fields.reduce<SketchRef | null>((found, field) => found ?? ref(field), null);
  const outside = (fields: readonly string[], drawn: SketchRef | null) => {
    const field = fields.find((name) => definition.getField(name) !== undefined);
    return field === undefined
      ? null
      : externalRef(call, handle, given, definition.getField(field), drawn);
  };
  const value = (field: string) => {
    const held = definition.getField(field);
    return held === undefined ? null : magnitude(call, held, field);
  };
  const choice = <T extends string>(field: string, options: readonly T[]): T => {
    const held = untag(definition.getField(field)) ?? options[0];
    const known = options.find((option) => option === held);
    return known ?? call.fail(`${field} must be one of ${options.join(", ")}.`);
  };
  const [localFirst, localSecond] = [anyOf(FIRST), anyOf(SECOND)];
  // A spline or ellipse taken over from outside (Onshape's Use) is stored as it was drawn then. It
  // stays that way, and `skSolve` checks that it still lies on the edge.
  const own = sketch.entities.find((entity) => entity.id === localFirst?.entity);
  const used = definition.getField("externalSecond");
  if (
    given === "PROJECTED" &&
    used !== undefined &&
    own &&
    !localFirst!.part &&
    (isFree(own) || own.kind === "ellipse" || own.kind === "ellipticalArc")
  ) {
    sketch.used.push({ id: own.id, edge: outsideEntity(call, handle, used) });
    return isFree(own) ? null : { id, type: "FIX", first: localFirst, ...ALONE };
  }
  // Std leaves a dimension's value undefined when its units are wrong.
  const [length, angle] = [value("length"), value("angle")];
  const fields = {
    id,
    first: localFirst ?? outside(EXTERNAL_FIRST, localSecond),
    second: localSecond ?? outside(EXTERNAL_SECOND, localFirst),
    mirror: ref("localMirror"),
    direction: choice("direction", DIRECTIONS),
    alignment: choice("alignment", ALIGNMENTS),
  };
  const both = (first: SketchRef | null, second: SketchRef | null) =>
    first && second
      ? ([first, second] as const)
      : regenError(call, "SKETCH_CONSTRAINT_TWO_ENTITIES");
  const middle = given === "MIDPOINT" ? ref("localMidpoint") : null;
  if (middle) {
    const ends = both(
      ref("localEntity1") ?? outside(["externalEntity1"], null),
      ref("localEntity2") ?? outside(["externalEntity2"], null),
    );
    return { ...fields, first: middle, second: null, type: "MIDDLE", ends };
  }
  const offset = given === "OFFSET" ? ref("localSecondOffset") : null;
  const originals = ["localMaster", "externalMaster", "localSecond", "externalSecond"];
  if (
    given === "OFFSET" &&
    originals.filter((field) => definition.getField(field) !== undefined).length !==
      (offset ? 2 : 1)
  )
    return call.unsupported(
      "A sketch offset with another number of originals than offset curves is not supported locally yet.",
    );
  if (offset) {
    const pairs = [
      both(ref("localOffset"), ref("localMaster") ?? outside(["externalMaster"], null)),
      both(offset, ref("localSecond") ?? outside(["externalSecond"], null)),
    ];
    return { ...fields, first: null, second: null, type: "OFFSETS", pairs };
  }
  if (given === "BEZIER_DEGREE") {
    const degree = value("bezierDegree");
    const bezier = sketch.entities.find(({ id }) => id === localFirst?.entity);
    if (bezier?.kind !== "bezier" || localFirst?.part || degree !== bezier.poles.length - 1)
      return call.unsupported(
        "A Bézier curve with another degree than it's drawn with is not supported locally yet.",
      );
    return null;
  }
  if (LIES_ON.includes(given)) return { ...fields, type: "COINCIDENT" };
  const half = (field: string) => {
    const named = untag(definition.getField(field));
    if (named === undefined) return null;
    return named === "LEFT"
      ? 1
      : named === "RIGHT"
        ? -1
        : call.unsupported(`The sketch constraint field ${field} is neither LEFT nor RIGHT.`);
  };
  const halves = [half("halfSpace0"), half("halfSpace1")] as const;
  // A diameter measured from a centerline: the point or line is half of it away.
  if (given === "CENTERLINE_DIMENSION") {
    if (length === null) return regenError(call, "SKETCH_DIMENSION_DIST_ERROR");
    return { ...fields, type: "DISTANCE", length: length / 2, halves };
  }
  const geometric = GEOMETRIC_CONSTRAINT_TYPES.find((known) => known === given);
  if (geometric) return { ...fields, type: geometric };
  if (given === "ANGLE") {
    if (angle === null) return regenError(call, "SKETCH_DIMENSION_FAILED");
    if (!Number.isFinite(angle)) return regenError(call, "SKETCH_DIMENSION_INFINITY");
    return { ...fields, type: given, angle };
  }
  const dimension = DIMENSION_TYPES.find((known) => known === given);
  if (dimension) {
    if (length === null) return regenError(call, "SKETCH_DIMENSION_DIST_ERROR");
    if (!Number.isFinite(length)) return regenError(call, "SKETCH_DIMENSION_INFINITY");
    return { ...fields, type: dimension, length, halves };
  }
  if (given === "NONE") return regenError(call, "SKETCH_CONSTRAINT_UNKNOWN");
  return call.unsupported(`Sketch constraint ${given} is not supported locally yet.`);
}

export const SKETCH_BUILTINS = {
  newSketch: ([ctx, id, value], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, value, "value");
    const plane = definition.getField("sketchPlane");
    if (untag(plane) instanceof FsMap === false)
      return call.unsupported(
        "Sketching on a face query is not supported locally yet; pass a Plane (e.g. from evPlane).",
      );
    // A feature pattern repeats sketches too, in the order they were drawn among the features.
    model.noteStart(id);
    const drawnOn = sketchPlane(call, plane);
    const on = definition.getField("planeReference");
    const drawnInto =
      on !== undefined && untag(definition.getField("disableImprinting")) !== true
        ? outlineOf(oc, model, resolve(call, model, oc, on))
        : { outline: new Map<string, Shape>(), cuts: [], onRegion: false };
    // A feature pattern draws its repeats on the original's plane, for this to move into place.
    const given = definition.getField("transform");
    const repeated = given !== undefined && model.patternInstances.length > 0;
    const move = repeated ? toTrsf(call, oc, given) : null;
    if (move && (move.IsNegative() || drawnInto.outline.size))
      return call.unsupported(
        "Repeating a sketch in a mirror, or one drawn on a part's face, is not supported locally yet.",
      );
    const sketch = new Sketch(idOf(id), move ? movedPlane(oc, move, drawnOn) : drawnOn, {
      ...drawnInto,
      repeated,
    });
    return new FsBuiltin<SketchHandle>({ sketch, model });
  },
  isSketch: ([value]) =>
    value instanceof FsBuiltin &&
    (value.native as SketchHandle | undefined)?.sketch instanceof Sketch,
  skLineSegment: sketchEntity((call, value) => ({
    kind: "line",
    start: position(call, value, "start"),
    end: position(call, value, "end"),
  })),
  skCircle: sketchEntity((call, value) => ({
    kind: "circle",
    center: position(call, value, "center"),
    radius: optional(call, value, "radius", 0),
  })),
  skArc: sketchEntity((call, value) =>
    // Drawn empty, for an initial guess to place, like other entities (see `position`).
    ["start", "mid", "end"].every((field) => value.getField(field) === undefined)
      ? { kind: "arc", center: [0, 0], radius: 0, start: [0, 0], end: [0, 0] }
      : arcThrough(
          call,
          vector(call, value.getField("start"), 2, "start"),
          vector(call, value.getField("mid"), 2, "mid"),
          vector(call, value.getField("end"), 2, "end"),
        ),
  ),
  skPoint: sketchEntity((call, value) => ({
    kind: "point",
    position: position(call, value, "position"),
  })),
  skEllipse: sketchEntity((call, value) => ({ kind: "ellipse", ...ellipseOf(call, value) })),
  skEllipticalArc: sketchEntity((call, value) => ({
    kind: "ellipticalArc",
    ...ellipseOf(call, value),
    startParameter: optional(call, value, "startParameter", 0),
    endParameter: optional(call, value, "endParameter", 0),
  })),
  skBezier: sketchEntity((call, value) => {
    const poles = points(call, value, "points");
    return poles.length > MOST_DEGREE + 1
      ? call.unsupported(
          `A Bézier curve of degree ${poles.length - 1} can't be drawn here, only ones up to ${MOST_DEGREE}.`,
        )
      : { kind: "bezier", poles };
  }),
  skConicSegment: sketchEntity((call, value) => {
    for (const field of ["lowParameter", "highParameter"])
      if (value.getField(field) !== undefined)
        return call.unsupported(`skConicSegment ${field} is not supported locally yet.`);
    const rho = untag(value.getField("rho"));
    if (typeof rho !== "number" || !(rho > 0 && rho < 1))
      return regenError(call, "SKETCH_CONIC_FAILED");
    return {
      kind: "conic",
      start: position(call, value, "start"),
      control: position(call, value, "controlPoint"),
      end: position(call, value, "end"),
      rho,
    };
  }),
  skFitSpline: sketchEntity(fitSplineOf),
  // Placed by an initial guess alone: a spline by its control points, such as one that follows
  // other geometry.
  skSpline: sketchEntity((call, value) =>
    value.getField("guess") === undefined
      ? UNPLACED_SPLINE
      : call.unsupported("skSpline with a guess of its own is not supported locally yet."),
  ),
  skSplineSegment: sketchEntity(() => UNPLACED_SPLINE),
  /** Onshape's own numbers for entities, by id; read when the sketch solves (see `withGuess`). */
  skSetInitialGuess: ([sketch, guess], call) => {
    const { sketch: target } = sketchOf(call, sketch);
    for (const [key, values] of map(call, guess, "initialGuess").entries())
      target.guesses.set(
        String(untag(key)),
        [...array(call, values, "initial guess")].map((n, i) =>
          number(call, n, `initial guess[${i}]`),
        ),
      );
    // Placed at once where it can be: constraints added after read what's drawn.
    for (const [i, entity] of target.entities.entries()) {
      const numbers = target.guesses.get(entity.id);
      const placed = numbers ? withGuess(entity, numbers) : entity;
      if (typeof placed === "string") continue;
      // It has ends to name only now.
      if (target.isNamedBy(placed)) return call.unsupported(twoNamed(placed.id));
      target.entities[i] = placed;
    }
    return undefined;
  },
  skConstraint: ([sketch, id, value], call) => {
    const handle = sketchOf(call, sketch);
    const { sketch: target } = handle;
    const constraint = constraintOf(call, handle, String(untag(id)), map(call, value, "value"));
    if (!constraint) return undefined;
    const problem = checkConstraint([...target.entities, ...target.externals], constraint);
    if (problem)
      return "error" in problem
        ? regenError(call, problem.error)
        : call.unsupported(problem.unsupported);
    target.constraints.push(constraint);
    return undefined;
  },
  skSolve: ([sketch], call) => {
    const { sketch: target, model } = sketchOf(call, sketch);
    const entities = target.entities.map((entity) => {
      const guess = target.guesses.get(entity.id);
      const placed = guess ? withGuess(entity, guess) : entity;
      if (typeof placed === "string") return call.unsupported(placed);
      if (guess && target.isNamedBy(placed)) return call.unsupported(twoNamed(placed.id));
      return placed;
    });
    const taken = entities.find(({ id }) => target.externals.some((seen) => isNameIn(id, seen.id)));
    if (taken) return call.unsupported(twoNamed(taken.id));
    const moves: SketchMove[] = [];
    const solve = (constraints: readonly SketchConstraint[]) =>
      solveConstraints([...entities, ...target.externals], constraints, call.unsupported, moves);
    const settled = solve(target.constraints);
    if (!settled) {
      // Such as lines held parallel, told to run the same way but drawn opposite ways, and nothing
      // else wrong. No recording shows whether Onshape turns one round, fails too, or looks past it.
      const loose = target.constraints.map((constraint) => ({
        ...constraint,
        alignment: "UNSPECIFIED" as const,
      }));
      if (
        model.exact &&
        target.constraints.some(({ alignment }) => alignment !== "UNSPECIFIED") &&
        solve(loose)
      )
        return call.unsupported(
          "The sketch only solves without a constraint's alignment, and what Onshape does then isn't known. Leave alignment out of constraints between lines.",
        );
      return regenError(call, "SKETCH_SOLVE_FAILED");
    }
    const solved = settled.slice(0, entities.length);
    // Checked on the solved geometry: constraints may size what was drawn empty.
    if (solved.some(degenerate)) return regenError(call, "SKETCH_INPUT_INVALID");
    const oc = model.oc!;
    for (const { id, edge } of target.used) {
      const own = solved.find((entity) => entity.id === id);
      if (
        own &&
        own.kind !== "point" &&
        edge.type === "EDGE" &&
        follows(oc, target.plane, edgeOf(oc, target.plane, own), edge, ON_DRAWING)
      )
        continue;
      return call.unsupported(
        `The edge that the sketch takes over as ${id}${own ? ` (${describe(own)})` : ""} isn't where it was drawn, and how the sketch follows it is not supported locally yet.`,
      );
    }
    const crossed = crossingItself(solved);
    if (crossed)
      return call.unsupported(
        `${crossed.id} (${describe(crossed)}) crosses or touches itself, and which regions that makes is not supported locally yet.`,
      );
    const before = model.geometry.entities;
    // An operation between creating and solving the sketch may have replaced its outline.
    const outline = [...target.outline].flatMap(([id, shape]) => {
      const edge = before.get(id);
      return edge?.shape === shape ? [edge] : [];
    });
    const step =
      outline.length === target.outline.size
        ? model.rebuilding?.start(model.geometry, target.id, outline, {
            sketch: target.plane,
            solved,
            cuts: target.cuts,
            onRegion: target.onRegion,
          })
        : undefined;
    model.geometry = step?.kept ?? addSketch(oc, model.geometry, target, solved);
    step?.save?.(model.geometry);
    recordOwnerPlane(oc, model, before, target.plane, moves);
    // How Onshape runs a curve drawn clockwise isn't known.
    model.noteUnknownWays(
      [...model.geometry.entities.values()]
        .filter(({ id, type, sketch }) => type === "EDGE" && sketch?.clockwise && !before.has(id))
        .map(({ id }) => id),
    );
    target.solved = true;
    return undefined;
  },
  // With checkAllEntities, every entity's sketch must lie in the first one's plane; otherwise only
  // the first entity counts. Either way the first entity's sketch plane comes back.
  evOwnerSketchPlane: ([ctx, args], call) => {
    const { model, oc } = kernel(call, ctx);
    const definition = map(call, args, "arg");
    const entities = resolve(call, model, oc, definition.getField("entity"));
    const checked =
      untag(definition.getField("checkAllEntities")) === true ? entities : entities.slice(0, 1);
    const planes = checked.map((entity) => ownerPlane(call, model, entity));
    const [first, ...rest] = planes;
    if (!first || rest.some((plane) => !plane || !coplanar(first, plane)))
      return regenError(call, "CANNOT_RESOLVE_PLANE");
    return stdPlane(call, first.origin, first.normal, first.x);
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;
