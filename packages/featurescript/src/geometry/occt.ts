import init, { type GeomAbs_CurveType, type GeomAbs_SurfaceType } from "replicad-opencascadejs";

/**
 * OpenCascade (WASM) access. Geometry is kept in meters, the unit std passes to builtins, so builtins
 * never convert; OpenCascade's 1e-7 confusion tolerance is 0.1 µm at that scale.
 *
 * Shapes are not freed: freeing ones that the topology registry still references would corrupt it,
 * so a long-lived process replaces its OpenCascade once {@link wasmMemoryBytes} grows too large.
 * Short-lived objects (points, triangles) should be freed where they're read.
 */
export type Oc = Awaited<ReturnType<typeof init>>;
export type Shape = InstanceType<Oc["TopoDS_Shape"]>;
type ShapeList = InstanceType<Oc["NCollection_List_TopoDS_Shape"]>;

let loading: Promise<Oc> | undefined;
/**
 * Instantiates OpenCascade once per process (~100 ms warm, ~0.5 GB of WASM memory). Its stdout
 * chatter (STEP transfer statistics) is dropped; failures surface as exceptions and status codes.
 */
export const loadOcct = (): Promise<Oc> => (loading ??= init({ print: () => {} }));

/** How much WASM memory OpenCascade holds. It only grows. */
export function wasmMemoryBytes(oc: Oc): number {
  // A WebAssembly.Memory; this package's types don't include the WebAssembly namespace.
  const memory = "wasmMemory" in oc ? oc.wasmMemory : undefined;
  return typeof memory === "object" &&
    memory !== null &&
    "buffer" in memory &&
    memory.buffer instanceof ArrayBuffer
    ? memory.buffer.byteLength
    : 0;
}

/**
 * Runs a boolean, section or split that leaves the shapes given to it exactly as they are. Without
 * this, OpenCascade may loosen the tolerances of its input, which every earlier state of the
 * geometry shares: a Part Studio that's rebuilt keeps those.
 */
export function runOn<T extends InstanceType<Oc["BRepAlgoAPI_BuilderAlgo"]>>(
  oc: Oc,
  algorithm: T,
): T {
  algorithm.SetNonDestructive(true);
  algorithm.Build(new oc.Message_ProgressRange());
  return algorithm;
}

/** What two shapes share. */
export function commonOf(oc: Oc, one: Shape, other: Shape) {
  const common = new oc.BRepAlgoAPI_Common();
  common.SetArguments(toList(oc, [one]));
  common.SetTools(toList(oc, [other]));
  return runOn(oc, common);
}

/** The vertices and edges where two shapes cross or touch. */
export const sectionOf = (oc: Oc, one: Shape, other: Shape) =>
  runOn(oc, new oc.BRepAlgoAPI_Section(one, other, false));

export type ShapeKind = "SOLID" | "SHELL" | "FACE" | "WIRE" | "EDGE" | "VERTEX" | "COMPOUND";

/** Identity-keyed set of shapes. `IsSame` ignores orientation, like OpenCascade's shape maps. */
export class ShapeSet<T> {
  private readonly buckets = new Map<number, { shape: Shape; value: T }[]>();
  private readonly oc: Oc;
  constructor(oc: Oc) {
    this.oc = oc;
  }
  private hash(shape: Shape) {
    return this.oc.ReplicadShapeHasher.HashCode(shape, 2 ** 31 - 1);
  }
  get(shape: Shape): T | undefined {
    return this.buckets.get(this.hash(shape))?.find((entry) => entry.shape.IsSame(shape))?.value;
  }
  has(shape: Shape) {
    return this.get(shape) !== undefined;
  }
  /** Updates the value and returns true only for the first occurrence. */
  set(shape: Shape, value: T): boolean {
    const hash = this.hash(shape);
    const bucket = this.buckets.get(hash);
    if (!bucket) {
      this.buckets.set(hash, [{ shape, value }]);
      return true;
    }
    const existing = bucket.find((entry) => entry.shape.IsSame(shape));
    if (existing) {
      existing.value = value;
      return false;
    }
    bucket.push({ shape, value });
    return true;
  }
}

/** Unique sub-shapes of `kind` in `shape`, in exploration order. */
export function subShapes(oc: Oc, shape: Shape, kind: ShapeKind): Shape[] {
  const seen = new ShapeSet<true>(oc);
  const out: Shape[] = [];
  for (
    const explorer = new oc.TopExp_Explorer(shape, oc.TopAbs_ShapeEnum[`TopAbs_${kind}`]);
    explorer.More();
    explorer.Next()
  ) {
    const current = explorer.Current();
    if (seen.set(current, true)) out.push(current);
  }
  return out;
}

/** Copies an OpenCascade shape list into an array (the binding has no iterator). */
export function fromList(oc: Oc, list: ShapeList): Shape[] {
  const copy = new oc.NCollection_List_TopoDS_Shape(list);
  const out: Shape[] = [];
  while (!copy.IsEmpty()) {
    out.push(copy.First());
    copy.RemoveFirst();
  }
  return out;
}

export function toList(oc: Oc, shapes: readonly Shape[]): ShapeList {
  const list = new oc.NCollection_List_TopoDS_Shape();
  for (const shape of shapes) list.Append(shape);
  return list;
}

export const shapeKind = (shape: Shape): ShapeKind => {
  const name = String(shape.ShapeType()).replace("TopAbs_", "");
  return name as ShapeKind;
};

/** Edges that appear twice in one face (cylinder seams). Onshape's kernel has no such edges. */
export function seamEdges(oc: Oc, shape: Shape): ShapeSet<true> {
  const seams = new ShapeSet<true>(oc);
  for (const face of subShapes(oc, shape, "FACE"))
    for (const edge of subShapes(oc, face, "EDGE"))
      if (oc.BRep_Tool.IsClosed(oc.TopoDS.Edge(edge), oc.TopoDS.Face(face))) seams.set(edge, true);
  return seams;
}

type WithoutGeomAbs<T> = T extends `GeomAbs_${infer Kind}` ? Kind : never;
/** An OpenCascade surface type without its `GeomAbs_` prefix: `"Plane"`, `"BSplineSurface"`... */
export type SurfaceKind = WithoutGeomAbs<GeomAbs_SurfaceType>;
/** An OpenCascade curve type without its `GeomAbs_` prefix: `"Line"`, `"BSplineCurve"`... */
export type CurveKind = WithoutGeomAbs<GeomAbs_CurveType>;
const PREFIX = "GeomAbs_".length;

// The casts hold because every GetType value is its type's GeomAbs_ name.
/** What kind of surface a surface adaptor (`BRepAdaptor_Surface`, ...) holds. */
export const surfaceKind = (surface: { GetType(): GeomAbs_SurfaceType }) =>
  surface.GetType().slice(PREFIX) as SurfaceKind;
/** What kind of curve a curve adaptor (`BRepAdaptor_Curve`, `BRepAdaptor_Curve2d`, ...) holds. */
export const curveKind = (curve: { GetType(): GeomAbs_CurveType }) =>
  curve.GetType().slice(PREFIX) as CurveKind;

/** Point coordinates as a plain tuple. */
export const xyz = (
  point: InstanceType<Oc["gp_Pnt"]> | InstanceType<Oc["gp_Dir"]> | InstanceType<Oc["gp_Vec"]>,
): [number, number, number] => [point.X(), point.Y(), point.Z()];

/**
 * The way a planar surface faces: its x axis cross its y axis, as OpenCascade measures a face's
 * outside. That's its axis's direction, or the opposite where the plane's frame is left-handed (a
 * disc turned by a revolve has one). A reversed face faces the other way again.
 */
export function planeFacing(plane: InstanceType<Oc["gp_Pln"]>): [number, number, number] {
  const position = plane.Position();
  const [x, y, z] = xyz(position.Direction());
  return position.Direct() ? [x, y, z] : [-x, -y, -z];
}
