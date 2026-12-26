import { addBodies, historyOf, imagesOf, type EntityType, type GeometryState } from "./Model.ts";
import { runOn, curveKind, ShapeSet, subShapes, toList, xyz, type Oc, type Shape } from "./occt.ts";

export type Vec3 = readonly [number, number, number];
export type Vec2 = readonly [number, number];

/** A sketch plane: origin plus orthonormal x and normal, in meters. */
export interface SketchPlane {
  readonly origin: Vec3;
  readonly normal: Vec3;
  readonly x: Vec3;
}

interface EntityBase {
  readonly id: string;
  readonly construction: boolean;
}
export interface SketchPoint extends EntityBase {
  readonly kind: "point";
  readonly position: Vec2;
}
export interface SketchLine extends EntityBase {
  readonly kind: "line";
  readonly start: Vec2;
  readonly end: Vec2;
}
export interface SketchCircle extends EntityBase {
  readonly kind: "circle";
  readonly center: Vec2;
  readonly radius: number;
}
/** A circular arc that runs counterclockwise from `start` to `end`, as Onshape stores arcs. */
export interface SketchArc extends EntityBase {
  readonly kind: "arc";
  readonly center: Vec2;
  readonly radius: number;
  readonly start: Vec2;
  readonly end: Vec2;
  /** Drawn clockwise (only an initial guess says so): its `"<id>.start"` is `end` here, and back. */
  readonly clockwise?: boolean;
  /** Drawn clockwise through three points, which names its ends the other way round. */
  readonly swapped?: boolean;
}
export interface SketchEllipse extends EntityBase {
  readonly kind: "ellipse";
  readonly center: Vec2;
  /** Unit direction `majorRadius` lies along. As in std, it may be the shorter radius. */
  readonly majorAxis: Vec2;
  readonly majorRadius: number;
  readonly minorRadius: number;
}
/**
 * Part of an ellipse, counterclockwise from `startParameter` to `endParameter`. Parameters have
 * period 1: 0 is on the major axis, 0.25 on the minor axis.
 */
export interface SketchEllipticalArc extends Omit<SketchEllipse, "kind"> {
  readonly kind: "ellipticalArc";
  readonly startParameter: number;
  readonly endParameter: number;
}
/** A Bézier curve by its control points; it passes through the first and last. */
export interface SketchBezier extends EntityBase {
  readonly kind: "bezier";
  readonly poles: readonly Vec2[];
}
/** A conic from `start` to `end`, bent toward `control` by `rho` (0.5 is a parabola). */
export interface SketchConic extends EntityBase {
  readonly kind: "conic";
  readonly start: Vec2;
  readonly control: Vec2;
  readonly end: Vec2;
  readonly rho: number;
}
/**
 * A spline through `points`, closed when the last point repeats the first. Without `parameters`
 * the points are spaced by chord length over [0, 1], as `opFitSpline` does; derivatives are per
 * unit parameter and only apply to open splines.
 */
export interface SketchFitSpline extends EntityBase {
  readonly kind: "fitSpline";
  readonly points: readonly Vec2[];
  readonly parameters: readonly number[] | null;
  readonly startDerivative: Vec2 | null;
  readonly endDerivative: Vec2 | null;
}
/** Sketch geometry in plane coordinates, meters. */
export type SketchEntity =
  | SketchPoint
  | SketchLine
  | SketchCircle
  | SketchArc
  | SketchEllipse
  | SketchEllipticalArc
  | SketchBezier
  | SketchConic
  | SketchFitSpline;
type SketchCurve = Exclude<SketchEntity, SketchPoint>;

/** The points of an entity that constraints name as `"<entity id>.<part>"`, e.g. `"line1.start"`. */
export type SketchPart = "start" | "end" | "center";
const PARTS: Readonly<Record<SketchEntity["kind"], readonly SketchPart[]>> = {
  point: [],
  line: ["start", "end"],
  circle: ["center"],
  arc: ["start", "end", "center"],
  ellipse: ["center"],
  ellipticalArc: ["start", "end", "center"],
  bezier: ["start", "end"],
  conic: ["start", "end"],
  fitSpline: ["start", "end"],
};

/** Whether a fit spline closes on itself. */
const isClosed = (spline: SketchFitSpline) =>
  spline.points.length > 2 && same(spline.points[0]!, spline.points.at(-1)!);
/** The end of an entity that constraints call `part`; a clockwise arc's are swapped. */
const storedPart = (entity: SketchEntity, part: SketchPart): SketchPart =>
  entity.kind !== "arc" || !entity.clockwise || part === "center"
    ? part
    : part === "start"
      ? "end"
      : "start";
const same = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]) < ZERO_LENGTH;

/** The point at `parameter` (period 1) on an ellipse. */
export function ellipsePoint(
  ellipse: Omit<SketchEllipse, "kind" | "id" | "construction">,
  parameter: number,
): Vec2 {
  const [angle, [mx, my]] = [2 * Math.PI * parameter, ellipse.majorAxis];
  const [along, across] = [
    ellipse.majorRadius * Math.cos(angle),
    ellipse.minorRadius * Math.sin(angle),
  ];
  return [
    ellipse.center[0] + along * mx - across * my,
    ellipse.center[1] + along * my + across * mx,
  ];
}

/** An open curve's start and end; null for closed ones and points. */
function curveEnds(entity: SketchEntity): readonly [Vec2, Vec2] | null {
  switch (entity.kind) {
    case "line":
    case "arc":
    case "conic":
      return [entity.start, entity.end];
    case "ellipticalArc":
      return [
        ellipsePoint(entity, entity.startParameter),
        ellipsePoint(entity, entity.endParameter),
      ];
    case "bezier":
      return [entity.poles[0]!, entity.poles.at(-1)!];
    case "fitSpline":
      return isClosed(entity) ? null : [entity.points[0]!, entity.points.at(-1)!];
    default:
      return null;
  }
}

/**
 * True when an entity can't become geometry: a zero or negative radius, coincident spline points, a conic
 * whose ends meet. Entities drawn without positions and never given an initial guess end up here.
 * A zero-length line isn't one: std's pointed `fCone` draws one at the apex, so it just makes no
 * edge (see `addSketch`).
 */
export function degenerate(entity: SketchEntity): boolean {
  // Negative radii included: OpenCascade can't build them.
  const tiny = (value: number) => !(value >= ZERO_LENGTH);
  switch (entity.kind) {
    case "point":
    case "line":
      return false;
    case "conic":
      return same(entity.start, entity.end);
    case "circle":
    case "arc":
      return tiny(entity.radius);
    case "ellipse":
    case "ellipticalArc":
      return tiny(entity.majorRadius) || tiny(entity.minorRadius);
    case "bezier":
      return entity.poles.every((pole) => same(pole, entity.poles[0]!));
    case "fitSpline":
      return entity.points.some((point, i) => i > 0 && same(entity.points[i - 1]!, point));
  }
}

/**
 * An entity placed by an `skSetInitialGuess` entry: the solver's own numbers for it, in meters
 * and radians. A circle's are its center, the unit direction angles start from, its radius, and 1
 * when it turns clockwise or -1; an arc's add its start and end angles. Onshape documents only the elliptical arc's (center, unit major axis, major and
 * minor radius, start and end angle); the point's, line's (a point, a direction and the start and
 * end parameters along it) and ellipse's follow the same pattern. Other kinds, or a guess of the
 * wrong length, return a message saying what can't be read.
 */
export function withGuess(entity: SketchEntity, guess: readonly number[]): SketchEntity | string {
  const sizes: Partial<Record<SketchEntity["kind"], number>> = {
    point: 2,
    line: 6,
    circle: 6,
    arc: 8,
    ellipse: 6,
    ellipticalArc: 8,
  };
  const size = sizes[entity.kind];
  if (size === undefined)
    return `An initial guess for ${entity.id} (${describe(entity)}) is not supported locally yet; its format isn't documented.`;
  if (guess.length !== size)
    return `The initial guess for ${entity.id} has ${guess.length} numbers; a ${entity.kind} takes ${size}.`;
  // Lengths are checked above, so every index read below exists.
  const n = (index: number) => guess[index]!;
  switch (entity.kind) {
    case "point":
      return { ...entity, position: [n(0), n(1)] };
    case "line": {
      const along = (t: number): Vec2 => [n(0) + t * n(2), n(1) + t * n(3)];
      return { ...entity, start: along(n(4)), end: along(n(5)) };
    }
    case "circle":
    case "arc": {
      const [center, radius, clockwise] = [[n(0), n(1)] as const, n(4), n(5) > 0];
      if (Math.abs(n(5)) !== 1 || Math.abs(Math.hypot(n(2), n(3)) - 1) > 1e-9)
        return `The initial guess for ${entity.id} isn't written the way circles are known to be.`;
      if (entity.kind === "circle") return { ...entity, center, radius };
      const at = (angle: number): Vec2 => {
        const [c, s] = [radius * Math.cos(angle), radius * Math.sin(angle) * (clockwise ? -1 : 1)];
        return [center[0] + c * n(2) - s * n(3), center[1] + c * n(3) + s * n(2)];
      };
      const [first, last] = [at(n(6)), at(n(7))];
      const [start, end] = clockwise ? [last, first] : [first, last];
      return { ...entity, center, radius, start, end, clockwise };
    }
    case "ellipse":
    case "ellipticalArc": {
      // Onshape uses the axis as given; one that isn't a unit vector would scale the curve.
      if (Math.abs(Math.hypot(n(2), n(3)) - 1) > 1e-9)
        return `The initial guess for ${entity.id} has a major axis that isn't a unit vector, which is not supported locally.`;
      const ellipse = {
        ...entity,
        center: [n(0), n(1)] as const,
        majorAxis: [n(2), n(3)] as const,
        majorRadius: n(4),
        minorRadius: n(5),
      };
      return ellipse.kind === "ellipse"
        ? ellipse
        : { ...ellipse, startParameter: n(6) / (2 * Math.PI), endParameter: n(7) / (2 * Math.PI) };
    }
    default:
      return entity;
  }
}

/** How messages name an entity's kind, e.g. "a Bézier curve". */
export function describe(entity: SketchEntity): string {
  const names: Record<SketchEntity["kind"], string> = {
    point: "a point",
    line: "a line",
    circle: "a circle",
    arc: "an arc",
    ellipse: "an ellipse",
    ellipticalArc: "an elliptical arc",
    bezier: "a Bézier curve",
    conic: "a conic",
    fitSpline: "a fit spline",
  };
  return names[entity.kind];
}

/** What a constraint points at: a whole entity, or one of its points. */
export interface SketchRef {
  readonly entity: string;
  readonly part: SketchPart | null;
}

// The std `ConstraintType` members the solver handles, by the value each holds. `skConstraint`
// stops the run on any other (NONE is a regen error), so a `SketchConstraint` holds one of these.
/** Constraint types that hold no value. */
export const GEOMETRIC_CONSTRAINT_TYPES = [
  "COINCIDENT",
  "HORIZONTAL",
  "VERTICAL",
  "PARALLEL",
  "PERPENDICULAR",
  "TANGENT",
  "EQUAL",
  "CONCENTRIC",
  "MIDPOINT",
  "MIRROR",
  "FIX",
  "NORMAL",
  "QUADRANT",
  "OFFSET",
] as const;
/** Constraint types that hold a length. ANGLE, the one other, holds an angle. */
export const DIMENSION_TYPES = [
  "DISTANCE",
  "LENGTH",
  "RADIUS",
  "DIAMETER",
  "MAJOR_DIAMETER",
  "MINOR_DIAMETER",
] as const;
export type GeometricConstraintType = (typeof GEOMETRIC_CONSTRAINT_TYPES)[number];
export type DimensionType = (typeof DIMENSION_TYPES)[number];
export type ConstraintType = GeometricConstraintType | DimensionType | "ANGLE";

/** An `skConstraint`, with its references resolved against the sketch's entities. */
export type SketchConstraint = {
  readonly id: string;
  readonly first: SketchRef | null;
  readonly second: SketchRef | null;
  /** The mirror line of a MIRROR (symmetric) constraint. */
  readonly mirror: SketchRef | null;
  /** `DimensionDirection` of a DISTANCE. */
  readonly direction: "MINIMUM" | "HORIZONTAL" | "VERTICAL";
  /** `DimensionAlignment`: which way round a directional distance or parallel pair goes. */
  readonly alignment: "UNSPECIFIED" | "ALIGNED" | "ANTI_ALIGNED";
} & (
  | { readonly type: GeometricConstraintType }
  /** Meters, finite. */
  | { readonly type: DimensionType; readonly length: number }
  /** Radians, finite. */
  | { readonly type: "ANGLE"; readonly angle: number }
);

/** How near a vertex of a sketch's regions is to a cut of its outline to be it, in meters. */
const ON_CUT = 1e-7;

/** An unsolved sketch: entities in plane coordinates and constraints, added to the context by `skSolve`. */
export class Sketch {
  readonly id: readonly string[];
  readonly plane: SketchPlane;
  readonly entities: SketchEntity[] = [];
  /** Geometry outside the sketch its constraints refer to, held still while it solves. */
  readonly externals: SketchEntity[] = [];
  /**
   * The edges of the face it's drawn on, by entity id, unless imprinting is off. They cut its
   * regions too, and are there when only points are drawn, or nothing: a pick of every vertex of the
   * sketch finds the face's corners, as recorded. But a region along one isn't the sketch's own
   * (`qSketchRegion` leaves it out).
   */
  readonly outline: ReadonlyMap<string, Shape>;
  /** Where OpenCascade ends an edge of that outline and Onshape may not. */
  readonly cuts: readonly Vec3[];
  /** That face is another sketch's region. */
  readonly onRegion: boolean;
  /** Drawn by a feature pattern's repeat, away from what the original's references name. */
  readonly repeated: boolean;
  readonly constraints: SketchConstraint[] = [];
  /** `skSetInitialGuess` entries by entity id, applied when the sketch is solved. */
  readonly guesses = new Map<string, readonly number[]>();
  solved = false;
  constructor(
    id: readonly string[],
    plane: SketchPlane,
    {
      outline,
      cuts,
      onRegion,
      repeated,
    }: Pick<Sketch, "outline" | "cuts" | "onRegion" | "repeated">,
  ) {
    this.id = id;
    this.plane = plane;
    this.outline = outline;
    this.cuts = cuts;
    this.onRegion = onRegion;
    this.repeated = repeated;
  }

  /**
   * Resolves a constraint reference the way std writes them: an entity id (`"rect.left"`), or an
   * entity id plus one of its points (`"rect.left.start"`). Entity ids may contain dots themselves.
   */
  ref(name: string): SketchRef | null {
    if (this.entities.some((entity) => entity.id === name)) return { entity: name, part: null };
    const dot = name.lastIndexOf(".");
    if (dot < 0) return null;
    const [id, part] = [name.slice(0, dot), name.slice(dot + 1)];
    const entity = this.entities.find((candidate) => candidate.id === id);
    const known = entity ? PARTS[entity.kind].find((candidate) => candidate === part) : undefined;
    return entity && known ? { entity: id, part: storedPart(entity, known) } : null;
  }
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Plane coordinates to world. */
function toWorld(plane: SketchPlane, [u, v]: Vec2): Vec3 {
  const y = cross(plane.normal, plane.x);
  return [0, 1, 2].map((i) => plane.origin[i]! + u * plane.x[i]! + v * y[i]!) as unknown as Vec3;
}

/** std's `TOLERANCE.zeroLength`, meters. */
const ZERO_LENGTH = 1e-8;

/** Counterclockwise angle of `point` around `center`, in the plane's (x, normal x x) frame. */
const angleAround = (center: Vec2, point: Vec2) =>
  Math.atan2(point[1] - center[1], point[0] - center[0]);

/** A plane direction (no origin) in world coordinates. */
function toWorldDirection(plane: SketchPlane, [u, v]: Vec2): Vec3 {
  const y = cross(plane.normal, plane.x);
  return [0, 1, 2].map((i) => u * plane.x[i]! + v * y[i]!) as unknown as Vec3;
}

function edgeOf(oc: Oc, plane: SketchPlane, entity: SketchCurve): Shape {
  const point = (p: Vec2) => new oc.gp_Pnt(...toWorld(plane, p));
  const points = (list: readonly Vec2[]) => {
    const array = new oc.NCollection_Array1_gp_Pnt(1, list.length);
    list.forEach((p, i) => array.SetValue(i + 1, point(p)));
    return array;
  };
  switch (entity.kind) {
    case "line":
      return new oc.BRepBuilderAPI_MakeEdge(point(entity.start), point(entity.end)).Edge();
    case "circle":
    case "arc": {
      // The circle's parameter is the plane angle, so an arc's edge starts at its counterclockwise
      // start (parameter 0 in std's evaluators), as in Onshape.
      const axis = new oc.gp_Ax2(
        point(entity.center),
        new oc.gp_Dir(...plane.normal),
        new oc.gp_Dir(...plane.x),
      );
      const circle = new oc.gp_Circ(axis, entity.radius);
      if (entity.kind === "circle") return new oc.BRepBuilderAPI_MakeEdge(circle).Edge();
      const from = angleAround(entity.center, entity.start);
      let sweep = angleAround(entity.center, entity.end) - from;
      while (sweep <= 0) sweep += 2 * Math.PI;
      return new oc.BRepBuilderAPI_MakeEdge(circle, from, from + sweep).Edge();
    }
    case "ellipse":
    case "ellipticalArc": {
      // OpenCascade's major radius must be the longer one; when std's isn't, its x axis is the
      // minor axis and parameters shift by a quarter turn.
      const [mx, my] = entity.majorAxis;
      const swapped = entity.majorRadius < entity.minorRadius;
      const axis = new oc.gp_Ax2(
        point(entity.center),
        new oc.gp_Dir(...plane.normal),
        new oc.gp_Dir(...toWorldDirection(plane, swapped ? [-my, mx] : [mx, my])),
      );
      const [major, minor] = swapped
        ? [entity.minorRadius, entity.majorRadius]
        : [entity.majorRadius, entity.minorRadius];
      const ellipse = new oc.gp_Elips(axis, major, minor);
      if (entity.kind === "ellipse") return new oc.BRepBuilderAPI_MakeEdge(ellipse).Edge();
      const from = 2 * Math.PI * entity.startParameter - (swapped ? Math.PI / 2 : 0);
      let sweep = 2 * Math.PI * ((entity.endParameter - entity.startParameter) % 1);
      if (sweep <= 0) sweep += 2 * Math.PI;
      return new oc.BRepBuilderAPI_MakeEdge(ellipse, from, from + sweep).Edge();
    }
    case "bezier":
      return new oc.BRepBuilderAPI_MakeEdge(new oc.Geom_BezierCurve(points(entity.poles))).Edge();
    case "conic": {
      // A rational quadratic Bézier: weight rho / (1 - rho) on the control point puts the
      // curve's midpoint rho of the way from the chord's midpoint to the control point.
      const weights = new oc.NCollection_Array1_double(1, 3);
      [1, entity.rho / (1 - entity.rho), 1].forEach((w, i) => weights.SetValue(i + 1, w));
      const curve = new oc.Geom_BezierCurve(
        points([entity.start, entity.control, entity.end]),
        weights,
      );
      return new oc.BRepBuilderAPI_MakeEdge(curve).Edge();
    }
    case "fitSpline":
      return fitSplineEdge(oc, plane, entity);
  }
}

/** The interpolated spline through a fit spline's points, as an edge. */
function fitSplineEdge(oc: Oc, plane: SketchPlane, spline: SketchFitSpline): Shape {
  const closed = isClosed(spline);
  const through = closed ? spline.points.slice(0, -1) : spline.points;
  const array = new oc.NCollection_Array1_gp_Pnt(1, through.length);
  through.forEach((p, i) => array.SetValue(i + 1, new oc.gp_Pnt(...toWorld(plane, p))));
  let parameters = spline.parameters;
  if (!closed && !parameters) {
    const chords = through.map((p, i) =>
      i === 0 ? 0 : Math.hypot(p[0] - through[i - 1]![0], p[1] - through[i - 1]![1]),
    );
    const total = chords.reduce((sum, chord) => sum + chord, 0);
    let walked = 0;
    parameters = chords.map((chord) => (walked += chord) / total);
  }
  const interpolate = parameters
    ? (() => {
        const values = new oc.NCollection_Array1_double(1, parameters.length);
        parameters.forEach((t, i) => values.SetValue(i + 1, t));
        return new oc.GeomAPI_Interpolate(
          new oc.NCollection_HArray1_gp_Pnt(array),
          new oc.NCollection_HArray1_double(values),
          closed,
          1e-9,
        );
      })()
    : new oc.GeomAPI_Interpolate(new oc.NCollection_HArray1_gp_Pnt(array), closed, 1e-9);
  const ends = closed ? [] : [spline.startDerivative, spline.endDerivative];
  if (ends.some((derivative) => derivative)) {
    const tangents = new oc.NCollection_Array1_gp_Vec(1, through.length);
    const flags = new oc.NCollection_Array1_bool(1, through.length);
    for (let i = 0; i < through.length; i++) {
      const derivative = i === 0 ? ends[0] : i === through.length - 1 ? ends[1] : null;
      const direction: Vec3 = derivative ? toWorldDirection(plane, derivative) : [0, 0, 0];
      tangents.SetValue(i + 1, new oc.gp_Vec(...direction));
      flags.SetValue(i + 1, Boolean(derivative));
    }
    interpolate.Load(tangents, new oc.NCollection_HArray1_bool(flags), false);
  }
  interpolate.Perform();
  if (!interpolate.IsDone()) throw new Error(`Couldn't fit the sketch spline ${spline.id}.`);
  return new oc.BRepBuilderAPI_MakeEdge(interpolate.Curve()).Edge();
}

function compound(oc: Oc, shapes: readonly Shape[]): Shape {
  const result = new oc.TopoDS_Compound();
  const builder = new oc.TopoDS_Builder();
  builder.MakeCompound(result);
  for (const shape of shapes) builder.Add(result, shape);
  return result;
}

/** A circle cut into `pieces`, redrawn to start where another curve crosses it; anything else as is. */
function seatedCircle(oc: Oc, edge: Shape, pieces: readonly Shape[]): Shape {
  if (pieces.length < 2 || !oc.BRep_Tool.IsClosed(edge)) return edge;
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
  if (curveKind(curve) !== "Circle") return edge;
  const at = (vertex: Shape) => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex)));
  const wrap = xyz(curve.Value(curve.FirstParameter()));
  const crossing = pieces
    .flatMap((piece) => subShapes(oc, piece, "VERTEX"))
    .map(at)
    .find((p) => Math.hypot(p[0] - wrap[0], p[1] - wrap[1], p[2] - wrap[2]) > ZERO_LENGTH);
  if (!crossing) return edge;
  const circle = curve.Circle();
  const center = xyz(circle.Location());
  const towards = new oc.gp_Dir(
    crossing[0] - center[0],
    crossing[1] - center[1],
    crossing[2] - center[2],
  );
  const axes = new oc.gp_Ax2(circle.Location(), circle.Axis().Direction(), towards);
  return new oc.BRepBuilderAPI_MakeEdge(new oc.gp_Circ(axes, circle.Radius())).Edge();
}

/**
 * Onshape-style regions: the bounded faces that the sketch's curves cut out of the sketch plane.
 * Splits a plane face larger than the sketch by every curve and keeps faces that don't touch its rim.
 * `cutBy` gives the places in `edges` of the curves a region's edge lies on.
 */
function sketchRegions(
  oc: Oc,
  plane: SketchPlane,
  edges: readonly Shape[],
): { readonly faces: readonly Shape[]; readonly cutBy: ShapeSet<number[]> } {
  const cutBy = new ShapeSet<number[]>(oc);
  if (edges.length === 0) return { faces: [], cutBy };
  // The sheet reaches four times past the farthest any curve gets from the plane's origin, and a
  // meter more. That's measured on each edge's own bounding box (a B-spline's by its poles), not
  // on the points it was drawn through: a fit spline can swing far past those.
  const reach = Math.max(
    ...edges.map((edge) => {
      const box = new oc.Bnd_Box();
      oc.BRepBndLib.Add(edge, box, false);
      const low = [box.GetXMin(), box.GetYMin(), box.GetZMin()];
      const high = [box.GetXMax(), box.GetYMax(), box.GetZMax()];
      return Math.hypot(
        ...plane.origin.map((o, i) => Math.max(Math.abs(low[i]! - o), Math.abs(high[i]! - o))),
      );
    }),
  );
  const bound = reach * 4 + 1;
  const gpPlane = new oc.gp_Pln(
    new oc.gp_Ax3(
      new oc.gp_Pnt(...plane.origin),
      new oc.gp_Dir(...plane.normal),
      new oc.gp_Dir(...plane.x),
    ),
  );
  const sheet = new oc.BRepBuilderAPI_MakeFace(gpPlane, -bound, bound, -bound, bound).Face();
  const split = (tools: readonly Shape[]) => {
    const splitter = new oc.BRepAlgoAPI_Splitter();
    splitter.SetArguments(toList(oc, [sheet]));
    splitter.SetTools(toList(oc, tools));
    runOn(oc, splitter);
    if (splitter.HasErrors()) return null;
    const history = historyOf(oc, splitter);
    return { shape: splitter.Shape(), pieces: tools.map((edge) => imagesOf(history, edge)) };
  };
  let done = split(edges);
  // OpenCascade cuts a circle where its parameter wraps too. Onshape's kernel doesn't, so circles
  // that other curves cross are cut again starting at a crossing.
  const seated = done && edges.map((edge, i) => seatedCircle(oc, edge, done!.pieces[i]!));
  if (seated?.some((edge, i) => edge !== edges[i])) done = split(seated);
  if (!done) return { faces: [], cutBy };
  done.pieces.forEach((pieces, i) => {
    for (const piece of pieces) cutBy.set(piece, [...(cutBy.get(piece) ?? []), i]);
  });
  // The unbounded outside is the face that still reaches the sheet's rim; its corners lie at
  // (+-bound, +-bound) in plane coordinates, while the sketch's curves stay well inside. Measured
  // along the plane's own axes: a world-axis box of a tilted sheet never reaches its rim.
  const y = cross(plane.normal, plane.x);
  const along = (axis: Vec3, at: Vec3) =>
    [0, 1, 2].reduce((sum, i) => sum + (at[i]! - plane.origin[i]!) * axis[i]!, 0);
  const touchesRim = (face: Shape) =>
    subShapes(oc, face, "VERTEX").some((vertex) => {
      const at = xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex)));
      return Math.max(Math.abs(along(plane.x, at)), Math.abs(along(y, at))) > bound * 0.99;
    });
  return {
    faces: subShapes(oc, done.shape, "FACE").filter((face) => !touchesRim(face)),
    cutBy,
  };
}

/**
 * Which of `loops` each region is part of. Where the edge of a sketch's face cuts through a loop, its
 * pieces share one; the rest of the face has none.
 */
function loopsOf(oc: Oc, regions: readonly Shape[], loops: readonly Shape[]): ShapeSet<number> {
  const found = new ShapeSet<number>(oc);
  if (loops.length === 0) return found;
  const common = new oc.BRepAlgoAPI_Common();
  common.SetArguments(toList(oc, regions));
  common.SetTools(toList(oc, loops));
  common.SetNonDestructive(true);
  common.Build(new oc.Message_ProgressRange());
  const history = historyOf(oc, common);
  // A region and the loop it's in have the same face in common.
  const inLoop = new ShapeSet<number>(oc);
  loops.forEach((loop, i) => {
    for (const face of imagesOf(history, loop)) inLoop.set(face, i);
  });
  for (const region of regions)
    for (const face of imagesOf(history, region)) {
      const loop = inLoop.get(face);
      if (loop !== undefined) found.set(region, loop);
    }
  return found;
}

/**
 * Adds a solved sketch to the context with the topology std documents for Onshape:
 * - one WIRE body per curve, whose body and edge carry the curve's id and whose end vertices are
 *   `"<id>.start"` and `"<id>.end"` (an arc's counterclockwise ends);
 * - one POINT body per point, and per circle, arc or ellipse center (`"<id>.center"`);
 * - one SHEET body of regions, whose faces, edges and vertices are sketch entities without an id.
 * Wire and point bodies are created by the sketch's `"wireOp"` operation, regions by the sketch.
 * A construction entity bounds no region and is construction, but for the ends of its curve; a center
 * always is. A zero-length line makes nothing. `entities` are the solved positions of the sketch's entities.
 */
export function addSketch(
  oc: Oc,
  state: GeometryState,
  sketch: Sketch,
  entities: readonly SketchEntity[],
): GeometryState {
  const wireOp = [...sketch.id, "wireOp"];
  const named = (entityId: string | null) => ({ sketch: { sketchId: sketch.id, entityId } });
  // A zero-length line (std's pointed cone draws one) makes no edge, body or region boundary.
  const curves = entities
    .filter((entity): entity is SketchCurve => entity.kind !== "point")
    .filter((entity) => entity.kind !== "line" || !same(entity.start, entity.end))
    .map((entity) => ({ entity, edge: edgeOf(oc, sketch.plane, entity) }));
  const wires = curves.map(({ entity, edge }) => {
    // A vertex is the curve's start if it sits there, else its end. Closed curves have none.
    const ends = curveEnds(entity);
    const start = ends && toWorld(sketch.plane, ends[0]);
    const end = (vertex: Shape) => {
      const at = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex));
      const atStart =
        start && Math.hypot(at.X() - start[0], at.Y() - start[1], at.Z() - start[2]) < ZERO_LENGTH;
      return storedPart(entity, atStart ? "start" : "end");
    };
    return {
      shape: new oc.BRepBuilderAPI_MakeWire(oc.TopoDS.Edge(edge)).Wire(),
      bodyType: "WIRE" as const,
      createdBy: wireOp,
      construction: entity.construction,
      annotate: (shape: Shape, type: EntityType) => {
        // The ends of a construction line aren't construction themselves, as recorded.
        const drawn = type === "VERTEX" ? { construction: false } : {};
        const { sketch: origin } = named(
          type === "VERTEX" ? `${entity.id}.${end(shape)}` : entity.id,
        );
        const turned = entity.kind === "arc" && (entity.clockwise || entity.swapped);
        return { ...drawn, sketch: turned ? { ...origin, clockwise: true } : origin };
      },
    };
  });
  // Vertices that aren't curve ends: points, and circle, arc and ellipse centers.
  const points = entities.flatMap((entity) => {
    if (!("center" in entity) && entity.kind !== "point") return [];
    const [id, position] =
      entity.kind === "point"
        ? [entity.id, entity.position]
        : [`${entity.id}.center`, entity.center];
    return [
      {
        shape: new oc.BRepBuilderAPI_MakeVertex(
          new oc.gp_Pnt(...toWorld(sketch.plane, position)),
        ).Vertex(),
        bodyType: "POINT" as const,
        createdBy: wireOp,
        construction: entity.construction,
        // Onshape doesn't count a center among the points that aren't construction, as recorded.
        annotate: (_shape: Shape, type: EntityType) =>
          type === "VERTEX" && entity.kind !== "point"
            ? { ...named(id), construction: true }
            : named(id),
      },
    ];
  });
  const bounding = curves.filter(({ entity }) => !entity.construction);
  const regions = sketchRegions(oc, sketch.plane, [
    ...bounding.map(({ edge }) => edge),
    ...sketch.outline.values(),
  ]);
  const drawn = addBodies(oc, state, wires).state;
  if (regions.faces.length === 0) return addBodies(oc, drawn, points).state;
  // What each region, and each edge and vertex of one, was cut from: the ids of the sketch's curves.
  const curveIds = new Map(
    [...drawn.entities.values()].flatMap(({ id, type, sketch: origin }) =>
      type === "EDGE" && origin?.sketchId === sketch.id ? [[origin.entityId, id]] : [],
    ),
  );
  const sources = [
    ...bounding.map(({ entity }) => curveIds.get(entity.id)),
    ...sketch.outline.keys(),
  ];
  // Where a curve runs along the face's own edge, the cut is the curve's.
  const cutFrom = (edge: Shape) => {
    const by = regions.cutBy.get(edge) ?? [];
    const drawnBy = by.filter((i) => i < bounding.length);
    return (drawnBy.length ? drawnBy : by).flatMap((i) => sources[i] ?? []);
  };
  const loopOf = sketch.outline.size
    ? loopsOf(
        oc,
        regions.faces,
        sketchRegions(
          oc,
          sketch.plane,
          bounding.map(({ edge }) => edge),
        ).faces,
      )
    : null;
  /** How many edges of the regions meet at each vertex. */
  const meetAt = new ShapeSet<number>(oc);
  const edges = new ShapeSet<true>(oc);
  for (const face of regions.faces)
    for (const edge of subShapes(oc, face, "EDGE")) {
      if (edges.has(edge)) continue;
      edges.set(edge, true);
      for (const end of subShapes(oc, edge, "VERTEX")) meetAt.set(end, (meetAt.get(end) ?? 0) + 1);
    }
  const atVertex = new ShapeSet<Set<string>>(oc);
  for (const face of regions.faces)
    for (const edge of subShapes(oc, face, "EDGE"))
      for (const vertex of subShapes(oc, edge, "VERTEX"))
        atVertex.set(vertex, new Set([...(atVertex.get(vertex) ?? []), ...cutFrom(edge)]));
  const pointOf = (vertex: Shape): Vec3 => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex)));
  // A closed curve other than a circle starts somewhere here, which shows once another crosses it.
  const starts = [...bounding.map(({ edge }) => edge), ...sketch.outline.values()].flatMap((edge) =>
    oc.BRep_Tool.IsClosed(edge) &&
    curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge))) !== "Circle"
      ? subShapes(oc, edge, "VERTEX").map(pointOf)
      : [],
  );
  const isCut = (vertex: Shape) => {
    const at = pointOf(vertex);
    return (
      [...starts, ...sketch.cuts].some(
        (cut) => Math.hypot(...cut.map((c, i) => c - at[i]!)) < ON_CUT,
      ) &&
      // Where another curve comes in, it's a corner after all. One that only runs along doesn't.
      (meetAt.get(vertex) ?? 0) < 3
    );
  };
  /** Why Onshape may not have this part of the regions. */
  const unsureOf = (shape: Shape, type: EntityType): string | undefined => {
    // Its regions and corners are recorded, but what an edge is picked for mostly minds its way.
    // The body leads std to all of its edges.
    const isTaken = (edge: Shape) =>
      (regions.cutBy.get(edge) ?? []).some((by) => by >= bounding.length);
    const taking = type === "EDGE" ? [shape] : type === "BODY" ? subShapes(oc, shape, "EDGE") : [];
    if (sketch.onRegion && taking.some(isTaken))
      return "Which way Onshape takes an edge that a sketch has from another sketch's region isn't known. Pick a line drawn in the sketch.";
    const ends =
      type === "VERTEX" ? [shape] : type === "EDGE" ? subShapes(oc, shape, "VERTEX") : [];
    return ends.some(isCut)
      ? "Whether Onshape ends an edge of this sketch where the local kernel does isn't known."
      : undefined;
  };
  const sheet = {
    shape: compound(oc, regions.faces),
    bodyType: "SHEET" as const,
    createdBy: sketch.id,
    annotate: () => named(null),
    origin: (shape: Shape, type: EntityType) => ({
      kind: "IMPRINT" as const,
      from:
        type === "VERTEX"
          ? [...(atVertex.get(shape) ?? [])]
          : type === "EDGE"
            ? cutFrom(shape)
            : [...new Set(subShapes(oc, shape, "EDGE").flatMap(cutFrom))],
      ...(type === "FACE" && loopOf ? { loop: loopOf.get(shape) ?? null } : {}),
      ...((unsure) => (unsure ? { unsure } : {}))(unsureOf(shape, type)),
    }),
  };
  return addBodies(oc, drawn, [sheet, ...points]).state;
}
