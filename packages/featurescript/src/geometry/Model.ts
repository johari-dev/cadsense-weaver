import { FsFault } from "../runtime/Errors.ts";
import { FsTagged, type FsValue } from "../runtime/Value.ts";
import {
  commonOf,
  fromList,
  planeFacing,
  seamEdges,
  shapeKind,
  ShapeSet,
  runOn,
  subShapes,
  surfaceKind,
  toList,
  type Oc,
  type Shape,
  xyz,
} from "./occt.ts";

/** A FeatureScript attribute on an entity. Unnamed ones are std's legacy form. */
export interface EntityAttribute {
  readonly name: string | null;
  readonly value: FsValue;
}

export type EntityType = "BODY" | "FACE" | "EDGE" | "VERTEX";
/** Matches std's `BodyType` members we produce. */
export type BodyType = "SOLID" | "SHEET" | "WIRE" | "POINT" | "MATE_CONNECTOR";

/** A mate connector's coordinate system: origin in meters, unit x and z axes. */
export interface Frame {
  readonly origin: readonly [number, number, number];
  readonly xAxis: readonly [number, number, number];
  readonly zAxis: readonly [number, number, number];
}

/** Where a sketch entity came from. */
export interface SketchOrigin {
  /** The sketch feature's id components. */
  readonly sketchId: readonly string[];
  /** The sketch entity id (`"hole0"`), or null for regions. */
  readonly entityId: string | null;
  /** An arc drawn clockwise, whose curve runs the other way from the edge here. */
  readonly clockwise?: boolean;
}

/**
 * Whether two legacy unnamed attributes count as one type, so an entity holds only one of them
 * (std's attributes.fs): the same type tag, or both untagged.
 */
export const sameAttributeType = (a: FsValue, b: FsValue): boolean =>
  (a instanceof FsTagged ? a.tag : null) === (b instanceof FsTagged ? b.tag : null);

/** A body, face, edge or vertex with a transient id that lasts for the life of the context. */
export interface Entity {
  readonly id: string;
  readonly type: EntityType;
  readonly shape: Shape;
  /** Id of the owning body; a body's is its own. */
  readonly body: string;
  readonly bodyType: BodyType;
  /** Id components of the operation that created it. `qCreatedBy` matches by prefix. */
  readonly createdBy: readonly string[];
  /**
   * Its other creators, per std's `qCreatedBy`: a split piece is also created by the split (and its
   * original's creator), and a merged entity by every merged entity's creators and the merge. That's
   * for features that split; a cut that splits a face isn't its creator, as recorded in Onshape.
   */
  readonly alsoCreatedBy?: readonly (readonly string[])[];
  /**
   * Operations that Onshape may count as its creators too, which isn't recorded: a boolean that
   * split it (a cut across an edge, a rib across a face, a pattern's copy of a slot), what was
   * merged into the face of a part that then cut a wall, and a cut whose wall or floor runs on from
   * one that was there.
   */
  readonly maybeCreatedBy?: readonly (readonly string[])[];
  /**
   * An edge that two parts' or cuts' edges ran on into. Onshape gives some of those to the older
   * feature alone and some to the newer, as recorded for a widened pocket: the floor's edges to the
   * older, those at the top to the newer. So whose it is isn't known, whatever `createdBy` says.
   */
  readonly ranOn?: true;
  readonly construction: boolean;
  readonly sketch: SketchOrigin | null;
  /** Extrude caps, for `qCapEntity`. */
  readonly cap: "START" | "END" | null;
  /** Attributes follow the entity through operations, and split pieces inherit them. */
  readonly attributes: readonly EntityAttribute[];
  /**
   * Properties from `setProperty`, keyed by `PropertyType` member (`"NAME"`) or `CUSTOM:<id>`: a
   * body's, or a face's appearance and name. They follow the entity through operations.
   */
  readonly properties: ReadonlyMap<string, FsValue>;
  /** Creation order; query results follow it. */
  readonly order: number;
  /** A mate connector's coordinate system, on its body and its one vertex. */
  readonly frame?: Frame;
}

/**
 * How an operation made an entity, in the terms Onshape's saved picks describe one:
 * - `SWEPT`: swept from a profile's face (a body), edge (a face) or vertex (an edge);
 * - `START`, `END`: a copy of the profile's face, edge or vertex on the first or last cap;
 * - `IMPRINT`: part of a sketch's regions, cut from sketch curves;
 * - `INTERSECT`: an edge between two faces that didn't meet before: a new one, or one between faces
 *   of different bodies;
 * - `COPY`: a pattern's copy of another entity, its seed;
 * - `BLEND`: a face put in place of an edge (a fillet's or chamfer's) or a corner.
 */
export interface Origin {
  readonly kind: "SWEPT" | "START" | "END" | "IMPRINT" | "INTERSECT" | "BLEND" | "COPY";
  readonly type: EntityType;
  /** The operation's id. */
  readonly operation: readonly string[];
  /**
   * What it was made from: the profile's vertex or edges (every one of them for a cap or body), the
   * sketch curves (those meeting at a region's corner), or the two faces an edge lies between, as
   * the operation left them.
   */
  readonly from: readonly string[];
  /**
   * For a sketch region where the edges of the sketch's face cut in too: which of the regions the
   * sketch's own curves make it's part of, or null for the rest of the face.
   */
  readonly loop?: number | null;
  /**
   * For what a sketch's regions are made of: why it isn't known whether Onshape has it too. A pick
   * that comes to it stops.
   */
  readonly unsure?: string;
}

/**
 * Whether `id` is an edge or corner that a sketch has only from the outline of the face it's on, and
 * from none of its own curves.
 */
export function ofOutline({ entities, origins }: GeometryState, id: string): boolean {
  const [made] = origins.get(id) ?? [];
  return made?.kind === "IMPRINT" && !made.from.some((from) => entities.get(from)?.sketch);
}

/** Whether face `id` is one a fillet or chamfer made, or a copy or piece of one. */
function isBlend({ origins, continued }: GeometryState, id: string): boolean {
  const queue = [id];
  const seen = new Set<string>();
  for (const next of queue) {
    if (seen.has(next)) continue;
    seen.add(next);
    for (const { kind, type, from } of origins.get(next) ?? []) {
      if (kind === "BLEND" && type === "FACE") return true;
      if (kind === "COPY") queue.push(...from);
    }
    queue.push(...(continued.get(next) ?? []));
  }
  return false;
}

export interface Cylinder {
  readonly origin: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
  /** A way square to it. */
  readonly x: readonly [number, number, number];
  readonly radius: number;
  /** A freeform face that isn't known to come from a round: whether Onshape has a cylinder there isn't known. */
  readonly unsure: boolean;
}
/**
 * The cylinder a face lies on. OpenCascade makes the round of an edge between two cylinders a
 * freeform surface, though a ball rolls along it as along any straight edge.
 */
export function cylinderOf(oc: Oc, state: GeometryState, face: Entity): Cylinder | null {
  if (face.type !== "FACE") return null;
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face.shape), true);
  const kind = surfaceKind(surface);
  if (kind === "Cylinder") {
    const cylinder = surface.Cylinder();
    const axis = cylinder.Axis();
    return {
      origin: xyz(axis.Location()),
      direction: xyz(axis.Direction()),
      x: xyz(cylinder.Position().XDirection()),
      radius: cylinder.Radius(),
      unsure: false,
    };
  }
  if (kind !== "BSplineSurface" && kind !== "BezierSurface") return null;
  const steps = [0, 0.25, 0.5, 0.75, 1];
  const [u, v] = [surface.FirstUParameter(), surface.FirstVParameter()];
  const [du, dv] = [surface.LastUParameter() - u, surface.LastVParameter() - v];
  const samples = steps.flatMap((s) =>
    steps.flatMap((t) => {
      const { Point, D1U, D1V } = surface.EvalD1(u + s * du, v + t * dv);
      const normal = unit(cross(xyz(D1U), xyz(D1V)));
      return normal ? [{ at: xyz(Point), normal }] : [];
    }),
  );
  const [first] = samples;
  if (!first || samples.length < steps.length ** 2) return null;
  const turned = samples.map((sample) => ({ sample, across: cross(first.normal, sample.normal) }));
  const most = turned.reduce((a, b) => (Math.hypot(...b.across) > Math.hypot(...a.across) ? b : a));
  const direction = Math.hypot(...most.across) > 1e-3 ? unit(most.across) : null;
  if (!direction || samples.some(({ normal }) => Math.abs(dot(normal, direction)) > 1e-3))
    return null;
  // Both normals point at the axis, or both away: `out` from the first point along its normal.
  const apart = minus(most.sample.at, first.at);
  const side = cross(direction, most.sample.normal);
  const out = dot(apart, side) / dot(first.normal, side);
  const origin = [0, 1, 2].map((i) => first.at[i]! + out * first.normal[i]!) as unknown as Vec3;
  const radius = Math.abs(out);
  const onIt = samples.every(({ at }) => {
    const away = minus(at, origin);
    const along = dot(away, direction);
    const off = Math.hypot(...away.map((c, i) => c - along * direction[i]!));
    return Math.abs(off - radius) < AS_ROUND;
  });
  const x = unit(cross(cross(direction, first.normal), direction));
  return onIt && x ? { origin, direction, x, radius, unsure: !isBlend(state, face.id) } : null;
}
/** How far a face may be off a cylinder to be one, in meters: OpenCascade's rounds are off by a tenth of it. */
const AS_ROUND = 1e-6;
type Vec3 = readonly [number, number, number];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (v: Vec3): Vec3 | null => {
  const length = Math.hypot(...v);
  return length > 0 ? [v[0] / length, v[1] / length, v[2] / length] : null;
};

/** Everything geometric in a context. Immutable, so rolling back a feature is keeping a reference. */
export interface GeometryState {
  readonly entities: ReadonlyMap<string, Entity>;
  readonly next: number;
  /**
   * For each entity id, the ids of the entities it came from other than itself, gathered over every
   * operation that made or changed it: a split face's pieces name the face, a face that absorbed
   * others in a merge names them, a face OpenCascade generated from an edge names the edge. Entries
   * outlive their entities, so a chain of operations can be followed back.
   */
  readonly lineage: ReadonlyMap<string, readonly string[]>;
  /**
   * The part of `lineage` that is the same thing going on: a split's pieces and the whole, a merge
   * and what went into it, always of one type. A fillet's face isn't its edge, a cut body isn't its
   * tool, a copy isn't its seed. Saved picks follow this, so one never lands on something else.
   */
  readonly continued: ReadonlyMap<string, readonly string[]>;
  /**
   * For each entity id, how it was made, where the operation says, first way first (a tool's edge is
   * also where a boolean put it on its target's face). Entries outlive their entities, so a saved
   * pick can name one that later operations changed.
   */
  readonly origins: ReadonlyMap<string, readonly Origin[]>;
}

/** A flat face's normal, out of its solid; null for any other face. */
/** The direction a flat face faces, or null for any other face. */
export function flatNormal(oc: Oc, face: Shape): readonly [number, number, number] | null {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), false);
  if (surfaceKind(surface) !== "Plane") return null;
  const [x, y, z] = planeFacing(surface.Plane());
  return String(face.Orientation()) === "TopAbs_REVERSED" ? [-x, -y, -z] : [x, y, z];
}

/**
 * Whether a face lies in another, larger one of the same surface, or an edge in a longer one of the
 * same curve, without anything left over.
 */
function liesWithin(oc: Oc, part: Shape, other: Shape): boolean {
  const kind = shapeKind(part);
  const sizeOf = (shape: Shape) => {
    const properties = new oc.GProp_GProps();
    if (kind === "FACE") oc.BRepGProp.SurfaceProperties(shape, properties, false, false);
    else oc.BRepGProp.LinearProperties(shape, properties, false, false);
    return Math.abs(properties.Mass());
  };
  if (sizeOf(part) >= sizeOf(other) * (1 - 1e-9)) return false;
  const rest = new oc.BRepAlgoAPI_Cut();
  rest.SetArguments(toList(oc, [part]));
  rest.SetTools(toList(oc, [other]));
  return !runOn(oc, rest).HasErrors() && subShapes(oc, rest.Shape(), kind).length === 0;
}

/** Whether an edge is longer than the one it goes on from: a cut beside it lengthened it. */
function isLonger(oc: Oc, edge: Shape, before: Shape): boolean {
  if (edge.IsSame(before)) return false;
  const [now, then] = [edge, before].map((shape) => {
    const properties = new oc.GProp_GProps();
    oc.BRepGProp.LinearProperties(shape, properties, false, false);
    return properties.Mass();
  }) as [number, number];
  return now > then * (1 + 1e-9);
}

export const emptyGeometry: GeometryState = {
  entities: new Map(),
  next: 1,
  lineage: new Map(),
  continued: new Map(),
  origins: new Map(),
};

/** `lineage` with `id` also coming from `sources` (never from itself). */
function descend(
  lineage: Map<string, readonly string[]>,
  id: string,
  sources: Iterable<string>,
): void {
  const all = [...new Set([...(lineage.get(id) ?? []), ...sources])].filter(
    (source) => source !== id,
  );
  if (all.length) lineage.set(id, all);
}

const NO_PROPERTIES: ReadonlyMap<string, FsValue> = new Map();

/** Per-entity details an operation knows about (caps, sketch origin, construction, copies). */
export type Annotate = (
  shape: Shape,
  type: EntityType,
) => Partial<Pick<Entity, "cap" | "sketch" | "construction" | "attributes" | "properties">>;

/** What an OpenCascade operation did to one input sub-shape. */
export interface History {
  deleted(shape: Shape): boolean;
  modified(shape: Shape): Shape[];
  generated(shape: Shape): Shape[];
}

/** History from an OpenCascade algorithm (`BRepAlgoAPI_*`, `BRepBuilderAPI_MakeShape`). */
export function historyOf(
  oc: Oc,
  algorithm: {
    Modified(s: Shape): InstanceType<Oc["NCollection_List_TopoDS_Shape"]>;
    Generated(s: Shape): InstanceType<Oc["NCollection_List_TopoDS_Shape"]>;
    IsDeleted(s: Shape): boolean;
  },
): History {
  return {
    deleted: (shape) => algorithm.IsDeleted(shape),
    modified: (shape) => fromList(oc, algorithm.Modified(shape)),
    generated: (shape) => fromList(oc, algorithm.Generated(shape)),
  };
}

/**
 * A copy of `shape`, without its mesh, for a kernel call that changes the shape it's given: earlier
 * states of the geometry share that one.
 */
export function copyOf(oc: Oc, shape: Shape): { shape: Shape; history: History } {
  const copy = new oc.BRepBuilderAPI_Transform(shape, new oc.gp_Trsf(), true, false);
  return { shape: copy.Shape(), history: historyOf(oc, copy) };
}

/**
 * The faces, edges and vertices Onshape would report for `shape`: no seam edges, and no vertices that
 * only sit on closed edges (a full circle has none in Parasolid). A seam is an edge closed on the one
 * face that uses it; where a cut left another face on it too (a half-lap across a pin's seam),
 * OpenCascade keeps it closed on the periodic face, but it's a real edge.
 */
export function topology(
  oc: Oc,
  shape: Shape,
): { faces: Shape[]; edges: Shape[]; vertices: Shape[] } {
  const allEdges = subShapes(oc, shape, "EDGE");
  // A point body: just its vertex.
  if (allEdges.length === 0)
    return { faces: [], edges: [], vertices: subShapes(oc, shape, "VERTEX") };
  const faces = subShapes(oc, shape, "FACE");
  const users = new ShapeSet<number>(oc);
  for (const face of faces)
    for (const edge of subShapes(oc, face, "EDGE")) users.set(edge, (users.get(edge) ?? 0) + 1);
  const seams = seamEdges(oc, shape);
  const edges = allEdges.filter(
    (edge) =>
      !(seams.has(edge) && users.get(edge) === 1) &&
      !oc.BRep_Tool.Degenerated(oc.TopoDS.Edge(edge)),
  );
  const bounding = new ShapeSet<true>(oc);
  for (const edge of edges)
    if (!oc.BRep_Tool.IsClosed(edge))
      for (const vertex of subShapes(oc, edge, "VERTEX")) bounding.set(vertex, true);
  return {
    faces,
    edges,
    vertices: subShapes(oc, shape, "VERTEX").filter((vertex) => bounding.has(vertex)),
  };
}

/**
 * The loosest vertex or edge tolerance a body may have, in meters. OpenCascade's chamfers leave
 * 1e-4 m; an inward offset turned inside out leaves 1e-3 m and still passes OpenCascade's check.
 * STEP imports are held to it too: the loosest of 45 sample files measured 6.9e-5 m.
 */
export const LOOSEST_TOLERANCE = 5e-4;

/** The largest vertex or edge tolerance in `shape`, in meters. */
export function loosestTolerance(oc: Oc, shape: Shape): number {
  let loosest = 0;
  for (const vertex of subShapes(oc, shape, "VERTEX"))
    loosest = Math.max(loosest, oc.BRep_Tool.Tolerance(oc.TopoDS.Vertex(vertex)));
  for (const edge of subShapes(oc, shape, "EDGE"))
    loosest = Math.max(loosest, oc.BRep_Tool.Tolerance(oc.TopoDS.Edge(edge)));
  return loosest;
}

/**
 * Why a body's shape is one no operation should report (OpenCascade built something invalid), or
 * null. Points and mate connectors are single vertices; wires and sheets must pass OpenCascade's
 * full check, geometry included (it alone catches a thicken deeper than a face's radius), and stay
 * within {@link LOOSEST_TOLERANCE}; solids must also be closed with a positive volume. It costs
 * about 6% of the test suite's time.
 */

function invalidity(oc: Oc, shape: Shape, bodyType: BodyType): string | null {
  if (bodyType === "POINT" || bodyType === "MATE_CONNECTOR") return null;
  if (!new oc.BRepCheck_Analyzer(shape, true, false).IsValid()) return "fails OpenCascade's check";
  if (loosestTolerance(oc, shape) > LOOSEST_TOLERANCE) return "has tolerances over 0.5 mm";
  if (bodyType !== "SOLID") return null;
  if (!subShapes(oc, shape, "SHELL").every((shell) => oc.BRep_Tool.IsClosed(shell)))
    return "isn't closed";
  const props = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
  return props.Mass() > 0 ? null : "has no positive volume";
}

/**
 * Stops the run when an operation's result body is invalid: not a status Onshape would report and
 * not an error FeatureScript can catch, since which error Onshape would raise isn't known. Builtins
 * that know their std error should check first; this is the backstop for every operation.
 */
function assertValid(oc: Oc, shape: Shape, bodyType: BodyType, createdBy: readonly string[]) {
  const why = invalidity(oc, shape, bodyType);
  if (why)
    throw new FsFault(
      "internal",
      `${createdBy.join(".")} produced an invalid ${bodyType.toLowerCase()} body (the kernel's shape ${why}); stopping rather than reporting a shape Onshape wouldn't make.`,
      [],
    );
}

interface NewBody {
  readonly shape: Shape;
  readonly bodyType: BodyType;
  readonly createdBy: readonly string[];
  readonly construction?: boolean;
  readonly annotate?: Annotate;
  readonly frame?: Frame;
  /** Ids of existing entities a new entity copies (a pattern's copy names its seed's entities). */
  readonly sources?: (shape: Shape, type: EntityType) => readonly string[];
  /** How the operation made a new entity (see {@link Origin}), if it can tell. */
  readonly origin?: (
    shape: Shape,
    type: EntityType,
  ) => Omit<Origin, "type" | "operation"> | undefined;
}

/** Adds brand-new bodies (and their topology), created by one operation. */
export function addBodies(
  oc: Oc,
  state: GeometryState,
  bodies: readonly NewBody[],
): { state: GeometryState; ids: string[] } {
  const entities = new Map(state.entities);
  const lineage = new Map(state.lineage);
  const origins = new Map(state.origins);
  let next = state.next;
  const ids: string[] = [];
  for (const body of bodies) {
    assertValid(oc, body.shape, body.bodyType, body.createdBy);
    const bodyId = `T${next++}`;
    ids.push(bodyId);
    const recordOrigin = (id: string, shape: Shape, type: EntityType) => {
      const origin = body.origin?.(shape, type);
      if (origin) origins.set(id, [{ ...origin, type, operation: body.createdBy }]);
    };
    recordOrigin(bodyId, body.shape, "BODY");
    const copyOf = (id: string, shape: Shape, type: EntityType) => {
      const from = body.sources?.(shape, type) ?? [];
      descend(lineage, id, from);
      if (from.length) origins.set(id, [{ kind: "COPY", type, operation: body.createdBy, from }]);
    };
    copyOf(bodyId, body.shape, "BODY");
    const make = (shape: Shape, type: EntityType, id: string): Entity => ({
      id,
      type,
      shape,
      body: bodyId,
      bodyType: body.bodyType,
      createdBy: body.createdBy,
      construction: body.construction ?? false,
      sketch: null,
      cap: null,
      attributes: [],
      properties: NO_PROPERTIES,
      order: next,
      ...(body.frame ? { frame: body.frame } : {}),
      ...body.annotate?.(shape, type),
    });
    entities.set(bodyId, make(body.shape, "BODY", bodyId));
    const { faces, edges, vertices } = topology(oc, body.shape);
    for (const [type, shapes] of [
      ["FACE", faces],
      ["EDGE", edges],
      ["VERTEX", vertices],
    ] as const)
      for (const shape of shapes) {
        const id = `T${next++}`;
        entities.set(id, make(shape, type, id));
        recordOrigin(id, shape, type);
        copyOf(id, shape, type);
      }
  }
  return { state: { entities, next, lineage, continued: state.continued, origins }, ids };
}

/** Removes bodies and everything they own. */
export function removeBodies(state: GeometryState, bodyIds: readonly string[]): GeometryState {
  const gone = new Set(bodyIds);
  return {
    entities: new Map([...state.entities].filter(([, entity]) => !gone.has(entity.body))),
    next: state.next,
    lineage: state.lineage,
    continued: state.continued,
    origins: state.origins,
  };
}

interface Replacement {
  /** Bodies whose shapes went into the operation; all are replaced. */
  readonly consumed: readonly string[];
  /** Bodies that may keep their ids in the result (boolean targets, or union tools). */
  readonly keepIds: readonly string[];
  /**
   * Which candidate keeps its id: the one contributing the most faces (subtraction keeps a target's
   * identity), or the earliest in `keepIds` that contributes at all (union keeps the first tool's).
   */
  readonly keepIdBy?: "most" | "earliest";
  /** Which boolean it is, if it's one; `common` also keeps what lies in the tools. */
  readonly boolean?: "join" | "cut" | "common" | "pattern";
  /** Result body shapes; a moved mate connector brings its moved frame. */
  readonly results: readonly {
    readonly shape: Shape;
    /**
     * For a cut: which of `keepIds` it's a piece of. Without it that's worked out from the faces
     * they share, which can't tell a target the cut removed from the neighbour it stood on.
     */
    readonly from?: string;
    readonly bodyType: BodyType;
    readonly frame?: Frame;
  }[];
  readonly history: History;
  /** What became of one body's shapes, where that isn't in `history` (parts cut one by one). */
  readonly historyFor?: (body: string) => History | undefined;
  /** Id components of the operation, for anything it creates. */
  readonly createdBy: readonly string[];
  readonly annotate?: Annotate;
  /** Ids of entities a result entity copies beyond what `history` says (a face pattern's seed). */
  readonly sources?: (shape: Shape, type: EntityType) => readonly string[];
}

/**
 * Replaces bodies after an operation, carrying transient ids across it with OpenCascade's history:
 * unchanged entities (the same shape still in the result, even where the history calls it deleted)
 * and one-to-one modified ones keep their ids; split ones get new ids but keep their creator;
 * generated and unexplained ones are new, created by the operation. What an entity is
 * (construction, sketch origin, cap, attributes) follows it to whatever continues it.
 */
export function replaceBodies(
  oc: Oc,
  state: GeometryState,
  replacement: Replacement,
): { state: GeometryState; ids: string[] } {
  const consumed = new Set(replacement.consumed);
  /** What became of each old entity, asked of the kernel once: a cut can leave many bodies. */
  const fates = new Map<string, { generated: Shape[]; modified: Shape[]; deleted: boolean }>();
  const fateOf = ({ id, body, shape }: Entity) => {
    let fate = fates.get(id);
    if (!fate) {
      const history = replacement.historyFor?.(body) ?? replacement.history;
      fate = {
        generated: history.generated(shape),
        modified: history.modified(shape),
        deleted: history.deleted(shape),
      };
      fates.set(id, fate);
    }
    return fate;
  };
  // In creation order, so when entities merge into one shape the oldest keeps its id, however
  // earlier operations happened to reinsert them. A cut's targets come before its tools: a tool's
  // face lying against a target's doesn't take that one over.
  const kept = (body: string) => replacement.keepIds.includes(body);
  const old = [...state.entities.values()]
    .filter((entity) => consumed.has(entity.body) && entity.type !== "BODY")
    .sort((a, b) => Number(kept(b.body)) - Number(kept(a.body)) || a.order - b.order);
  const entities = new Map([...state.entities].filter(([, entity]) => !consumed.has(entity.body)));
  const lineage = new Map(state.lineage);
  const continued = new Map(state.continued);
  const madeAs = new Map(state.origins);
  let next = state.next;
  const ids: string[] = [];
  const usedBodyIds = new Set<string>();
  // Ids already given to a face, edge or vertex of an earlier result body. Bodies that touched
  // going in can share a face coming out (two targets cut by one tool); each owns its own entity.
  const usedIds = new Set<string>();
  for (const result of replacement.results)
    assertValid(oc, result.shape, result.bodyType, replacement.createdBy);
  const topologies = replacement.results.map((result) => topology(oc, result.shape));
  // Sub-shapes across every result: a face split between two result bodies is a 1:n change, so
  // neither piece may continue its id, even though each body holds only one of them.
  const inAnyResult = new ShapeSet<true>(oc);
  for (const { faces, edges, vertices } of topologies)
    for (const shape of [...faces, ...edges, ...vertices]) inAnyResult.set(shape, true);

  // For qCreatedBy's split and merge rules: the kept bodies each result continues, the bodies split
  // across results, and the faces, edges and vertices split into several pieces.
  const presentIn = topologies.map(({ faces, edges, vertices }) => {
    const set = new ShapeSet<true>(oc);
    for (const shape of [...faces, ...edges, ...vertices]) set.set(shape, true);
    return set;
  });
  // A result continues a kept body when it holds an image that only that body's entities made and
  // no other result holds. Where bodies touch (two plates cut by one hole, a union's coplanar
  // sides) the images are both bodies', so they decide nothing; each body's own faces do.
  const imageBodies = new ShapeSet<Set<string>>(oc);
  const images: Shape[] = [];
  for (const entity of old) {
    if (!replacement.keepIds.includes(entity.body)) continue;
    for (const image of [entity.shape, ...fateOf(entity).modified]) {
      if (!inAnyResult.has(image)) continue;
      const bodies = imageBodies.get(image);
      if (bodies) bodies.add(entity.body);
      else {
        imageBodies.set(image, new Set([entity.body]));
        images.push(image);
      }
    }
  }
  // A body's own image in one result makes that result continue it. An image several bodies made
  // (coincident faces) counts too, unless one of those bodies continues in another result: that's
  // two bodies touching (the plates), not one made of both (identical cubes united).
  const holders = new ShapeSet<number[]>(oc);
  topologies.forEach(({ faces, edges, vertices }, index) => {
    for (const shape of [...faces, ...edges, ...vertices])
      holders.set(shape, [...(holders.get(shape) ?? []), index]);
  });
  const holdersOf = (image: Shape) => holders.get(image) ?? [];
  /** By result, the old entities something is left of there. */
  const leftIn: Entity[][] = topologies.map(() => []);
  for (const entity of old) {
    const { generated, modified } = fateOf(entity);
    const where = new Set([entity.shape, ...modified, ...generated].flatMap(holdersOf));
    for (const index of where) leftIn[index]!.push(entity);
  }
  const ownSources = presentIn.map(() => new Set<string>());
  for (const image of images) {
    const bodies = imageBodies.get(image)!;
    const holders = holdersOf(image);
    if (bodies.size === 1 && holders.length === 1) ownSources[holders[0]!]!.add([...bodies][0]!);
  }
  // Only a body's own images place it elsewhere; shared ones don't (coincident bodies cut into
  // pieces continue in every piece).
  const ownedElsewhere = (body: string, index: number) =>
    ownSources.some((set, other) => other !== index && set.has(body));
  const pieces = replacement.results.map(({ from }) => from && new Set([from]));
  /** Whether a body that could go on in this result isn't in it, only against it. */
  const onlyTouches = (body: string, index: number) => {
    const piece = pieces[index];
    return piece
      ? kept(body) && !piece.has(body)
      : !ownSources[index]!.has(body) && ownedElsewhere(body, index);
  };
  const sourceBodies = ownSources.map((set, index) => new Set(pieces[index] ?? set));
  for (const image of images) {
    const bodies = [...imageBodies.get(image)!];
    const holders = holdersOf(image);
    if (bodies.length < 2 || holders.length !== 1) continue;
    const index = holders[0]!;
    if (pieces[index] || bodies.some((body) => ownedElsewhere(body, index))) continue;
    for (const body of bodies) sourceBodies[index]!.add(body);
  }
  // What bodies share is part of every one of them, whichever of their faces are left on it.
  if (replacement.boolean === "common" && !pieces.some(Boolean))
    for (const set of sourceBodies) for (const body of replacement.keepIds) set.add(body);
  // A body that lies inside another leaves nothing of its own on their union, but it's in there.
  if (replacement.boolean === "join")
    for (const body of replacement.keepIds) {
      const shape = state.entities.get(body)?.shape;
      if (!shape || sourceBodies.some((set) => set.has(body))) continue;
      const index = replacement.results.findIndex(
        (result) => subShapes(oc, commonOf(oc, result.shape, shape).Shape(), "SOLID").length > 0,
      );
      if (index >= 0) sourceBodies[index]!.add(body);
    }
  /**
   * Every source's attributes, each once: what a merged entity carries. A name several sources set
   * keeps the primary entity's value, and so does an unnamed attribute's type, one per entity
   * (std's attributes.fs).
   */
  const mergedAttributes = (sources: readonly Entity[], first: readonly EntityAttribute[]) => {
    const merged = [...first];
    for (const attribute of sources.flatMap((source) => source.attributes))
      if (
        !merged.includes(attribute) &&
        !merged.some((kept) =>
          attribute.name === null
            ? kept.name === null && sameAttributeType(kept.value, attribute.value)
            : kept.name === attribute.name,
        )
      )
        merged.push(attribute);
    return merged;
  };
  /** Sources ordered primary first: the operation's `keepIds` order (a boolean's tools). */
  const byPrimary = (sources: readonly Entity[]) =>
    [...sources].sort((a, b) => rank(a.body) - rank(b.body));
  const rank = (body: string) => {
    const index = replacement.keepIds.indexOf(body);
    return index < 0 ? replacement.keepIds.length : index;
  };
  const splitBodies = new Set(
    replacement.keepIds.filter((body) => sourceBodies.filter((set) => set.has(body)).length > 1),
  );
  const splitEntities = new Set(
    old
      .filter(
        (entity) => fateOf(entity).modified.filter((shape) => inAnyResult.has(shape)).length > 1,
      )
      .map((entity) => entity.id),
  );
  /**
   * An entity's other creators: none, or `sources`' creators and this operation (see Entity).
   * Also those that may be: booleans that split it, and the makers of the `tools` faces and edges
   * it goes on from, past the one that made it.
   */
  const alsoCreatedBy = (
    sources: readonly Entity[],
    tools: readonly Entity[],
    wasSplit: boolean,
    createdBy: readonly string[],
    grew = false,
  ): Pick<Entity, "alsoCreatedBy" | "maybeCreatedBy" | "ranOn"> => {
    const type = (sources[0] ?? tools[0])?.type;
    const ranOn =
      [...sources, ...tools].some((source) => source.ranOn) ||
      grew ||
      (type === "EDGE" &&
        (tools.length > 0
          ? sources.length > 0
          : replacement.boolean === "join" && sources.length > 1));
    const byBoolean = wasSplit && replacement.boolean !== undefined && type !== "BODY";
    const split = wasSplit && !byBoolean;
    const maybeCreatedBy = [
      ...[...sources, ...tools].flatMap((source) => source.maybeCreatedBy ?? []),
      ...tools.flatMap((tool) => [tool.createdBy, ...(tool.alsoCreatedBy ?? [])]),
      ...((sources.length && tools.length) || grew ? [replacement.createdBy] : []),
      ...(byBoolean && !(replacement.boolean === "cut" && type === "FACE")
        ? [replacement.createdBy]
        : []),
    ];
    const creators =
      sources.length > 1 || split
        ? [
            ...sources.flatMap((source) => [source.createdBy, ...(source.alsoCreatedBy ?? [])]),
            replacement.createdBy,
          ]
        : (sources[0]?.alsoCreatedBy ?? []);
    const seen = new Set([createdBy.join(".")]);
    const unique = creators.filter((creator) => {
      const key = creator.join(".");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      ...(unique.length ? { alsoCreatedBy: unique } : {}),
      ...(maybeCreatedBy.length ? { maybeCreatedBy } : {}),
      ...(ranOn ? { ranOn } : {}),
    };
  };

  replacement.results.forEach((result, index) => {
    const { faces, edges, vertices } = topologies[index]!;
    const present = new ShapeSet<"FACE" | "EDGE" | "VERTEX">(oc);
    for (const face of faces) present.set(face, "FACE");
    for (const edge of edges) present.set(edge, "EDGE");
    for (const vertex of vertices) present.set(vertex, "VERTEX");
    // New sub-shape -> the entity it continues (or a creator for a fresh one).
    const assigned = new ShapeSet<{ id: string | null; from: Entity | null }>(oc);
    // New sub-shape -> every old entity it came from (split, merged or generated), for lineage.
    const origins = new ShapeSet<Entity[]>(oc);
    const cameFrom = (shape: Shape, entity: Entity) => {
      if (present.has(shape)) origins.set(shape, [...(origins.get(shape) ?? []), entity]);
    };
    // Histories give faces without the way they face in the result.
    const asFacing = new ShapeSet<Shape>(oc);
    for (const face of faces) asFacing.set(face, face);
    /**
     * Whether a flat face can go on as `shape`. One that stood against another part's face is gone
     * once they're joined, though OpenCascade says it became the face around it. A cut's walls and
     * floor face the other way from the tool's.
     */
    const facesOn = (shape: Shape, source: Entity) => {
      const { boolean } = replacement;
      if (boolean !== "join" && boolean !== "cut") return true;
      if (source.type !== "FACE" || shape.IsSame(source.shape)) return true;
      const face = asFacing.get(shape);
      if (!face) return true;
      const [a, b] = [flatNormal(oc, face), flatNormal(oc, source.shape)];
      if (!a || !b) return true;
      const tool = boolean === "cut" && !kept(source.body);
      return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > 0 !== tool;
    };
    /**
     * Faces and edges that add nothing where parts are joined: they lie within a larger one of an
     * older part, like the bottom of a boss that runs through its plate. As recorded in Onshape,
     * their feature isn't the larger one's creator. An older part's face within a newer one's stays
     * its own too.
     */
    const within = new Set<string>();
    const ageOf = ({ body }: Entity) => state.entities.get(body)?.order ?? 0;
    if (replacement.boolean === "join") {
      const joined = new ShapeSet<Entity[]>(oc);
      for (const entity of leftIn[index]!)
        if (entity.type === "FACE" || entity.type === "EDGE") {
          const { modified } = fateOf(entity);
          for (const shape of modified.length ? modified : [entity.shape])
            if (present.has(shape)) joined.set(shape, [...(joined.get(shape) ?? []), entity]);
        }
      for (const shape of [...faces, ...edges]) {
        const sources = (joined.get(shape) ?? []).filter((source) => facesOn(shape, source));
        for (const source of sources)
          if (
            sources.some(
              (other) => ageOf(other) < ageOf(source) && liesWithin(oc, source.shape, other.shape),
            )
          )
            within.add(source.id);
      }
    }
    // New sub-shape -> the old entities it continues (itself or modified, not generated).
    const continues = new ShapeSet<Entity[]>(oc);
    const carryOn = (shape: Shape, entity: Entity) => {
      if (present.has(shape)) continues.set(shape, [...(continues.get(shape) ?? []), entity]);
    };
    for (const entity of leftIn[index]!) {
      // Parts cut one by one have nothing to do with each other.
      const piece = pieces[index];
      if (piece && kept(entity.body) && !piece.has(entity.body)) continue;
      const fate = fateOf(entity);
      for (const shape of fate.generated) cameFrom(shape, entity);
      // A shape still in the result wasn't deleted, whatever the history says: OpenCascade's
      // fillet and chamfer report every edge and face they don't touch as deleted.
      if (fate.deleted && !present.has(entity.shape)) continue;
      const allModified = fate.modified.filter((shape) => inAnyResult.has(shape));
      // A tool's face that's unchanged in several parts is listed once for each.
      const modified = allModified.filter(
        (shape, i) =>
          present.has(shape) && !allModified.slice(0, i).some((before) => before.IsSame(shape)),
      );
      for (const shape of modified.length ? modified : [entity.shape]) {
        if (within.has(entity.id) || !facesOn(shape, entity)) continue;
        cameFrom(shape, entity);
        carryOn(shape, entity);
      }
      // An entity an earlier body continued can't continue here too; another may claim the shape.
      // Nor can one of a body that only touches this result: the face they share has its own there.
      if (usedIds.has(entity.id) || onlyTouches(entity.body, index)) continue;
      if (modified.length === 0 && present.has(entity.shape) && !assigned.has(entity.shape))
        assigned.set(entity.shape, { id: entity.id, from: entity });
      for (const shape of modified)
        if (!assigned.has(shape) && !within.has(entity.id) && facesOn(shape, entity))
          assigned.set(shape, { id: allModified.length === 1 ? entity.id : null, from: entity });
    }
    // The body keeps the id of the target it mostly came from. Wire and point bodies (mate
    // connectors) have no faces, so their edges or vertices vote instead.
    const votes = new Map<string, number>();
    for (const voters of [faces, edges, vertices]) {
      for (const shape of voters) {
        const from = assigned.get(shape)?.from;
        if (from && replacement.keepIds.includes(from.body))
          votes.set(from.body, (votes.get(from.body) ?? 0) + 1);
      }
      if (votes.size > 0) break;
    }
    const candidates = [...votes].filter(([id]) => !usedBodyIds.has(id));
    // A part cut on its own is known, even when nothing of its own faces is left: what a tool wholly
    // inside it keeps of it.
    const from = replacement.results[index]!.from;
    const keptBody =
      from !== undefined && !usedBodyIds.has(from) && candidates.length === 0
        ? from
        : replacement.keepIdBy === "earliest"
          ? replacement.keepIds.find((id) => candidates.some(([candidate]) => candidate === id))
          : candidates.sort((a, b) => b[1] - a[1])[0]?.[0];
    const keptEntity = keptBody ? state.entities.get(keptBody) : undefined;
    const bodyId = keptBody ?? `T${next++}`;
    usedBodyIds.add(bodyId);
    ids.push(bodyId);
    descend(
      lineage,
      bodyId,
      [faces, edges, vertices].flatMap((shapes) =>
        shapes.flatMap((shape) => (origins.get(shape) ?? []).map((origin) => origin.body)),
      ),
    );
    // Not the tools a body was cut with, nor another body it only touches.
    descend(
      continued,
      bodyId,
      replacement.keepIds.filter((body) => sourceBodies[index]!.has(body)),
    );
    const bodyCreatedBy = keptEntity?.createdBy ?? replacement.createdBy;
    const sources = [...sourceBodies[index]!].flatMap((body) => state.entities.get(body) ?? []);
    entities.set(bodyId, {
      id: bodyId,
      type: "BODY",
      shape: result.shape,
      body: bodyId,
      bodyType: result.bodyType,
      createdBy: bodyCreatedBy,
      ...alsoCreatedBy(
        sources,
        [],
        sources.some((source) => splitBodies.has(source.id)),
        bodyCreatedBy,
      ),
      construction: keptEntity?.construction ?? false,
      sketch: null,
      cap: null,
      // A split piece carries its body's attributes, kept id or not (attributes.fs).
      attributes:
        sources.length > 1
          ? mergedAttributes(byPrimary(sources).slice(1), byPrimary(sources)[0]!.attributes)
          : ((keptEntity ?? sources[0])?.attributes ?? []),
      properties: keptEntity?.properties ?? NO_PROPERTIES,
      order: keptEntity?.order ?? next,
      ...(result.frame ? { frame: result.frame } : {}),
    });
    /** The ids of the result's faces along each of its edges; faces come first in the loop below. */
    const facesAlong = new ShapeSet<{ id: string; from: Entity | null }[]>(oc);
    for (const [type, shapes] of [
      ["FACE", faces],
      ["EDGE", edges],
      ["VERTEX", vertices],
    ] as const)
      for (const shape of shapes) {
        const link = assigned.get(shape);
        const id = link?.id && !usedIds.has(link.id) ? link.id : `T${next++}`;
        usedIds.add(id);
        const copied = replacement.sources?.(shape, type) ?? [];
        descend(lineage, id, [...(origins.get(shape) ?? []).map((origin) => origin.id), ...copied]);
        if (type === "FACE")
          for (const edge of subShapes(oc, shape, "EDGE"))
            facesAlong.set(edge, [
              ...(facesAlong.get(edge) ?? []),
              { id, from: link?.from ?? null },
            ]);
        // A piece of a split entity was made the way the whole was.
        const whole = link?.from && link.from.id !== id ? madeAs.get(link.from.id) : undefined;
        if (whole) madeAs.set(id, whole);
        if (copied.length)
          madeAs.set(id, [
            ...(madeAs.get(id) ?? []),
            { kind: "COPY", type, operation: replacement.createdBy, from: copied },
          ]);
        const replaced = link
          ? []
          : (origins.get(shape) ?? []).filter((old) => old.type !== "FACE");
        if (type === "FACE" && replaced.length)
          madeAs.set(id, [
            {
              kind: "BLEND",
              type,
              operation: replacement.createdBy,
              from: replaced.map((old) => old.id),
            },
          ]);
        const [one, other, ...more] = (type === "EDGE" && facesAlong.get(shape)) || [];
        const newlyMet = !link || (one?.from && other?.from && one.from.body !== other.from.body);
        if (one && other && !more.length && newlyMet)
          madeAs.set(id, [
            ...(madeAs.get(id) ?? []),
            {
              kind: "INTERSECT",
              type,
              operation: replacement.createdBy,
              from: [one.id, other.id],
            },
          ]);
        const createdBy = link?.from?.createdBy ?? replacement.createdBy;
        const from = (continues.get(shape) ?? []).filter((source) =>
          sourceBodies[index]!.has(source.body),
        );
        // A cut's walls are its tools' faces; where one lay against a target's, that's the target's.
        const cutters = (continues.get(shape) ?? []).filter(
          (source) => !kept(source.body) && !from.includes(source),
        );
        const goesOn = from.length ? from : cutters;
        descend(
          continued,
          id,
          goesOn.map((source) => source.id),
        );
        entities.set(id, {
          id,
          type,
          shape,
          body: bodyId,
          bodyType: result.bodyType,
          createdBy,
          ...alsoCreatedBy(
            from,
            cutters,
            [...from, ...cutters].some((source) => splitEntities.has(source.id)),
            createdBy,
            replacement.boolean !== undefined &&
              type === "EDGE" &&
              goesOn.length === 1 &&
              isLonger(oc, shape, goesOn[0]!.shape),
          ),
          construction: link?.from?.construction ?? false,
          sketch: link?.from?.sketch ?? null,
          cap: link?.from?.cap ?? null,
          attributes:
            from.length > 1
              ? mergedAttributes(byPrimary(from).slice(1), byPrimary(from)[0]!.attributes)
              : (link?.from?.attributes ?? []),
          properties: link?.from?.properties ?? NO_PROPERTIES,
          order: link?.id ? link.from!.order : next,
          ...(result.frame && type === "VERTEX" ? { frame: result.frame } : {}),
          ...replacement.annotate?.(shape, type),
        });
        // Operation names (opHole's) follow the entity to what continues it, like its attributes.
        if (link?.from)
          for (const name of topologyNamesOf(oc, link.from.shape)) nameTopology(oc, shape, name);
      }
  });
  return { state: { entities, next, lineage, continued, origins: madeAs }, ids };
}

/**
 * Marks what a boolean may count as made by `makers` (see `Entity.maybeCreatedBy`): the faces, edges
 * and vertices of the bodies `into` that one of `parts` ended up on. For parts `replaceBodies`
 * doesn't know about, because their bodies stay or never were any.
 */
export function mayHaveMade(
  oc: Oc,
  state: GeometryState,
  into: ReadonlySet<string>,
  parts: readonly { readonly shape: Shape; readonly makers: readonly (readonly string[])[] }[],
  boolean: {
    readonly kind: "join" | "cut" | "common";
    readonly onto: (shape: Shape) => readonly Shape[];
  },
): GeometryState {
  const marks = new ShapeSet<{ shape: Shape; makers: readonly (readonly string[])[] }[]>(oc);
  for (const part of parts)
    for (const image of boolean.onto(part.shape))
      marks.set(image, [...(marks.get(image) ?? []), part]);
  const marked: [string, Entity][] = [];
  for (const entity of state.entities.values()) {
    if (!into.has(entity.body) || entity.type === "BODY") continue;
    const own = entity.type === "FACE" ? flatNormal(oc, entity.shape) : null;
    // A cut's walls and floor face the other way from the tool's.
    const fits = ({ shape }: { shape: Shape }) => {
      const normal = own && flatNormal(oc, shape);
      if (!own || !normal) return true;
      const along = own[0] * normal[0] + own[1] * normal[1] + own[2] * normal[2] > 0;
      return along === (boolean.kind !== "cut");
    };
    const makers = (marks.get(entity.shape) ?? []).filter(fits).flatMap((part) => part.makers);
    if (makers.length === 0) continue;
    const all = [...(entity.maybeCreatedBy ?? []), ...makers];
    const unique = new Map(all.map((maker) => [maker.join("."), maker]));
    marked.push([entity.id, { ...entity, maybeCreatedBy: [...unique.values()] }]);
  }
  return marked.length ? { ...state, entities: new Map([...state.entities, ...marked]) } : state;
}

/** A copy of `state` with `update` applied to the entities in `ids`, e.g. to set attributes. */
export function updateEntities(
  state: GeometryState,
  ids: readonly string[],
  update: (entity: Entity) => Entity,
): GeometryState {
  const entities = new Map(state.entities);
  for (const id of ids) {
    const entity = entities.get(id);
    if (entity) entities.set(id, update(entity));
  }
  return { ...state, entities };
}

/** Entities in creation order. */
export const ordered = (
  state: GeometryState,
  filter: (entity: Entity) => boolean = () => true,
): Entity[] =>
  [...state.entities.values()]
    .filter(filter)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, "en", { numeric: true }));

/** A body's faces, edges and vertices, each in {@link ordered}'s order. */
export interface BodyEntities {
  readonly FACE: readonly Entity[];
  readonly EDGE: readonly Entity[];
  readonly VERTEX: readonly Entity[];
}
const NO_ENTITIES: BodyEntities = { FACE: [], EDGE: [], VERTEX: [] };

/**
 * Looks up a body's faces, edges and vertices by its id, from one pass over `state`. Use it to
 * visit every body's entities: filtering {@link ordered} per body reads every entity for each
 * body, which takes seconds on a model of hundreds of bodies.
 */
export function entitiesByBody(state: GeometryState): (bodyId: string) => BodyEntities {
  const byBody = new Map<string, { FACE: Entity[]; EDGE: Entity[]; VERTEX: Entity[] }>();
  for (const entity of ordered(state)) {
    if (entity.type === "BODY") continue;
    let owned = byBody.get(entity.body);
    if (!owned) byBody.set(entity.body, (owned = { FACE: [], EDGE: [], VERTEX: [] }));
    owned[entity.type].push(entity);
  }
  return (bodyId) => byBody.get(bodyId) ?? NO_ENTITIES;
}

/** True when `id` starts with all of `prefix`'s components. */
export const startsWith = (id: readonly string[], prefix: readonly string[]) =>
  prefix.length <= id.length && prefix.every((part, i) => id[i] === part);

/** `shapes` without repeats of one shape (`IsSame`). */
function distinct(shapes: readonly Shape[]): Shape[] {
  return shapes.filter((shape, i) => shapes.findIndex((other) => other.IsSame(shape)) === i);
}

/**
 * What `history` turned `shape` into: nothing if deleted, its images if modified, else itself.
 * Each image once, so a face split and merged back again reads as one face, not a split.
 */
export function imagesOf(history: History, shape: Shape): Shape[] {
  if (history.deleted(shape)) return [];
  const modified = history.modified(shape);
  return modified.length ? distinct(modified) : [shape];
}

/**
 * Two operations run one after the other, as one history: what `first` made of a shape, carried
 * through `second`. For direct edits that chain booleans (fill, then cut) on the same body.
 */
export function chainHistory(first: History, second: History): History {
  const images = (shape: Shape) =>
    distinct(imagesOf(first, shape).flatMap((image) => imagesOf(second, image)));
  return {
    deleted: (shape) => images(shape).length === 0,
    modified: (shape) => {
      const out = images(shape);
      return out.length === 1 && out[0]!.IsSame(shape) ? [] : out;
    },
    generated: (shape) => [
      ...first.generated(shape).flatMap((made) => imagesOf(second, made)),
      ...imagesOf(first, shape).flatMap((image) => second.generated(image)),
    ],
  };
}

/**
 * A name an operation gave one of the faces, edges or vertices it made: `opHole`'s face names
 * (`qOpHoleFace`) and profile names (`qOpHoleProfile`).
 */
export interface TopologyName {
  readonly kind: "HOLE_FACE" | "HOLE_PROFILE";
  /** Id components of the naming operation. */
  readonly operation: readonly string[];
  readonly name: string | null;
  /** Transient id of the entity that identifies the hole (`opHole`'s `identities`), if given. */
  readonly identity: string | null;
}

const topologyNames = new WeakMap<Oc, ShapeSet<TopologyName[]>>();

/**
 * Records `name` on `shape` (once). Names belong to that exact face, edge or vertex; replaceBodies
 * copies them to whatever continues it, so they follow the entity through later operations, and
 * rolling a feature back can't leave stale names, since its shapes are gone with it. A boolean can share one face between a kept tool and its target; both
 * then carry the name.
 */
export function nameTopology(oc: Oc, shape: Shape, name: TopologyName): void {
  const names = topologyNames.get(oc) ?? new ShapeSet<TopologyName[]>(oc);
  topologyNames.set(oc, names);
  const existing = names.get(shape) ?? [];
  const same = (other: TopologyName) =>
    other.kind === name.kind &&
    other.name === name.name &&
    other.identity === name.identity &&
    other.operation.join("/") === name.operation.join("/");
  if (!existing.some(same)) names.set(shape, [...existing, name]);
}

/** Names operations recorded on `shape`, for the queries that find them. */
export const topologyNamesOf = (oc: Oc, shape: Shape): readonly TopologyName[] =>
  topologyNames.get(oc)?.get(shape) ?? [];
