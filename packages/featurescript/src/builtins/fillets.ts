import { chainHistory, flatNormal, historyOf, imagesOf, type History } from "../geometry/Model.ts";
import { curveKind, ShapeSet, subShapes, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import { normalNear } from "./faceEdit.ts";

interface Rounded {
  readonly shape: Shape;
  readonly history: History;
}

/**
 * OpenCascade's fillet tolerances. Its own are meant for millimeters (a surface may be off by 1e-4),
 * and shapes here are in meters: that would be 0.1 mm, and the small corners of a plate's pockets
 * failed on it, most of all where two round walls meet. So lengths are a thousandth of its own; the
 * angle, the ones in a surface's own parameters and the relative one stay.
 */
const ANGLE = 1e-2;
const LENGTH = 1e-7;
const PARAMETER = 1e-5;
const DEFLECTION = 1e-3;

/**
 * `shape` with `edges` rounded, or null when OpenCascade can't, or makes something invalid. Where it
 * fails in meters it gets a second try in millimeters: some of its limits can't be set.
 */
export function roundEdges(
  oc: Oc,
  shape: Shape,
  edges: readonly Shape[],
  radius: number,
): Rounded | null {
  const round = (shape: Shape, edges: readonly Shape[], radius: number, length: number) => {
    try {
      const fillet = new oc.BRepFilletAPI_MakeFillet(shape);
      fillet.SetParams(ANGLE, length, PARAMETER, length, PARAMETER, DEFLECTION);
      for (const edge of edges) fillet.Add(radius, oc.TopoDS.Edge(edge));
      const made = fillet.Shape();
      if (!new oc.BRepCheck_Analyzer(made, true, false).IsValid()) return null;
      const present = new ShapeSet<true>(oc);
      for (const kind of ["FACE", "EDGE", "VERTEX"] as const)
        for (const part of subShapes(oc, made, kind)) present.set(part, true);
      const history = historyOf(oc, fillet);
      // OpenCascade calls everything it doesn't touch deleted.
      const deleted = (part: Shape) => !present.has(part) && history.deleted(part);
      return { shape: made, history: { ...history, deleted } };
    } catch {
      return null;
    }
  };
  const direct = round(shape, edges, radius, LENGTH);
  if (direct || narrowWall(oc, shape, edges, radius)) return direct;
  const scaled = (shape: Shape, by: number): Rounded => {
    const scale = new oc.gp_Trsf();
    scale.SetScale(new oc.gp_Pnt(0, 0, 0), by);
    const made = new oc.BRepBuilderAPI_Transform(shape, scale, true, false);
    return { shape: made.Shape(), history: historyOf(oc, made) };
  };
  const large = scaled(shape, 1000);
  const made = round(
    large.shape,
    edges.flatMap((edge) => imagesOf(large.history, edge)),
    radius * 1000,
    LENGTH * 1000,
  );
  if (!made) return null;
  const back = scaled(made.shape, 1 / 1000);
  return {
    shape: back.shape,
    history: chainHistory(chainHistory(large.history, made.history), back.history),
  };
}

/**
 * A flat wall too narrow for the rounds of two straight edges along it, with its width and a point
 * on it; null when there's none. The rounds would run into each other, which OpenCascade can't build.
 */
export function narrowWall(
  oc: Oc,
  shape: Shape,
  edges: readonly Shape[],
  radius: number,
): { readonly width: number; readonly at: Vec3 } | null {
  const chosen = new ShapeSet<true>(oc);
  for (const edge of edges) chosen.set(edge, true);
  /** The rounded edges along each flat face, and the faces that meet at each edge. */
  const walls: { readonly face: Shape; readonly normal: Vec3; readonly along: Shape[] }[] = [];
  const meeting = new ShapeSet<Shape[]>(oc);
  for (const face of subShapes(oc, shape, "FACE")) {
    const normal = flatNormal(oc, face);
    const along = subShapes(oc, face, "EDGE").filter((edge) => chosen.has(edge));
    for (const edge of along) meeting.set(edge, [...(meeting.get(edge) ?? []), face]);
    if (normal && along.length > 1) walls.push({ face, normal: [...normal], along });
  }
  for (const { face, normal, along } of walls) {
    const lines = along.flatMap((edge) => {
      const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
      if (curveKind(curve) !== "Line") return [];
      const { Point, D1 } = curve.EvalD1((curve.FirstParameter() + curve.LastParameter()) / 2);
      const other = (meeting.get(edge) ?? []).find((one) => !one.IsSame(face));
      if (!other) return [];
      const beside = normalNear(oc, other, xyz(Point)).normal;
      // How far from the edge the round starts: the walls turn by the angle between their normals.
      const cosine = Math.max(-1, Math.min(1, dot(normal, beside)));
      return [
        { at: xyz(Point), along: unit(xyz(D1)), start: radius * Math.tan(Math.acos(cosine) / 2) },
      ];
    });
    for (const [i, a] of lines.entries())
      for (const b of lines.slice(i + 1)) {
        if (Math.abs(dot(a.along, b.along)) < 1 - 1e-9) continue;
        const apart = a.at.map((c, k) => b.at[k]! - c) as unknown as Vec3;
        const along = dot(apart, a.along);
        const width = Math.hypot(...apart.map((c, k) => c - along * a.along[k]!));
        if (width < (a.start + b.start) * (1 - 1e-9)) return { width, at: a.at };
      }
  }
  return null;
}
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};
