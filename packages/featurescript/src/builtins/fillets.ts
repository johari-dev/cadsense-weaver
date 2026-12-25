import { chainHistory, flatNormal, historyOf, imagesOf, type History } from "../geometry/Model.ts";
import {
  curveKind,
  ShapeSet,
  subShapes,
  surfaceKind,
  xyz,
  type Oc,
  type Shape,
} from "../geometry/occt.ts";
import { distance } from "../geometry/Query.ts";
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
 * `shape` with `edges` rounded; throws when OpenCascade can't. Upright corners (see {@link upright})
 * have one right answer, so they're built with tolerances that fit, in millimeters if meters fail,
 * and count only when they come out plain. Others keep OpenCascade's own tolerances: where a round
 * runs over onto other faces it can build something else than Onshape, as recorded, and what comes
 * out of better tolerances there would pass for right.
 */
export function roundEdges(oc: Oc, shape: Shape, edges: readonly Shape[], radius: number): Rounded {
  const round = (shape: Shape, edges: readonly Shape[], radius: number, length: number | null) => {
    const fillet = new oc.BRepFilletAPI_MakeFillet(shape);
    if (length) fillet.SetParams(ANGLE, length, PARAMETER, length, PARAMETER, DEFLECTION);
    for (const edge of edges) fillet.Add(radius, oc.TopoDS.Edge(edge));
    return { shape: fillet.Shape(), history: historyOf(oc, fillet) };
  };
  if (!upright(oc, shape, edges)) return round(shape, edges, radius, null);
  const plainly = (shape: Shape, edges: readonly Shape[], radius: number, length: number) => {
    try {
      const made = round(shape, edges, radius, length);
      return isPlain(oc, shape, edges, made) ? kept(oc, made) : null;
    } catch {
      return null;
    }
  };
  const direct = plainly(shape, edges, radius, LENGTH);
  if (direct) return direct;
  const scaled = (shape: Shape, by: number): Rounded => {
    const scale = new oc.gp_Trsf();
    scale.SetScale(new oc.gp_Pnt(0, 0, 0), by);
    const made = new oc.BRepBuilderAPI_Transform(shape, scale, true, false);
    return { shape: made.Shape(), history: historyOf(oc, made) };
  };
  const large = scaled(shape, 1000);
  const made = plainly(
    large.shape,
    edges.flatMap((edge) => imagesOf(large.history, edge)),
    radius * 1000,
    LENGTH * 1000,
  );
  if (!made) return round(shape, edges, radius, null);
  const back = scaled(made.shape, 1 / 1000);
  return {
    shape: back.shape,
    history: chainHistory(chainHistory(large.history, made.history), back.history),
  };
}

/**
 * Whether `edges` are corners like those of a plate's pockets: straight, each between two walls
 * that are flat or cylinders, ending on flat faces, and no two meeting. A ball rolls along such an
 * edge as a cylinder.
 */
function upright(oc: Oc, shape: Shape, edges: readonly Shape[]): boolean {
  const chosen = new ShapeSet<true>(oc);
  const ends = new ShapeSet<true>(oc);
  for (const edge of edges) {
    if (curveKind(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge))) !== "Line") return false;
    chosen.set(edge, true);
    for (const end of subShapes(oc, edge, "VERTEX")) {
      if (ends.has(end)) return false;
      ends.set(end, true);
    }
  }
  const walls = new ShapeSet<number>(oc);
  for (const face of subShapes(oc, shape, "FACE")) {
    const along = subShapes(oc, face, "EDGE").filter((edge) => chosen.has(edge));
    const kind = surfaceKind(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true));
    if (along.length > 0 && kind !== "Plane" && kind !== "Cylinder") return false;
    for (const edge of along) walls.set(edge, (walls.get(edge) ?? 0) + 1);
    if (kind === "Plane") continue;
    // Any face an edge ends on without running along it.
    const beside = new ShapeSet<true>(oc);
    for (const edge of along)
      for (const end of subShapes(oc, edge, "VERTEX")) beside.set(end, true);
    if (subShapes(oc, face, "VERTEX").some((end) => ends.has(end) && !beside.has(end)))
      return false;
  }
  return edges.every((edge) => walls.get(edge) === 2);
}

/**
 * Whether `made` is `shape` with every face still there and one new one for each of `edges`, and
 * nothing else of the shape where a corner was: OpenCascade rounds past a slot there without a word.
 */
function isPlain(oc: Oc, shape: Shape, edges: readonly Shape[], made: Rounded): boolean {
  if (!new oc.BRepCheck_Analyzer(made.shape, true, false).IsValid()) return false;
  const faces = new ShapeSet<true>(oc);
  for (const face of subShapes(oc, made.shape, "FACE")) faces.set(face, true);
  const before = subShapes(oc, shape, "FACE");
  const { history } = kept(oc, made);
  if (subShapes(oc, made.shape, "FACE").length !== before.length + edges.length) return false;
  if (
    !before.every(
      (face) => imagesOf(history, face).filter((image) => faces.has(image)).length === 1,
    )
  )
    return false;
  const boxed = before.map((face) => ({ face, box: boxOf(oc, face), ends: endsOf(oc, face) }));
  return edges.every((edge) => {
    const [round, ...more] = history.generated(edge).filter((face) => faces.has(face));
    return round !== undefined && more.length === 0 && isClear(oc, edge, round, boxed);
  });
}

function boxOf(oc: Oc, shape: Shape, by = 0) {
  const box = new oc.Bnd_Box();
  oc.BRepBndLib.Add(shape, box, false);
  box.Enlarge(by);
  return box;
}
const endsOf = (oc: Oc, shape: Shape) => {
  const ends = new ShapeSet<true>(oc);
  for (const end of subShapes(oc, shape, "VERTEX")) ends.set(end, true);
  return ends;
};

/**
 * Whether no face lies between `edge` and the `round` it became, or in the round's way, but the
 * walls and ends that meet at the edge.
 */
function isClear(
  oc: Oc,
  edge: Shape,
  round: Shape,
  faces: readonly {
    readonly face: Shape;
    readonly box: ReturnType<typeof boxOf>;
    readonly ends: ShapeSet<true>;
  }[],
): boolean {
  const meeting = subShapes(oc, edge, "VERTEX");
  const [from, to] = meeting.map((end) => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(end)))) as [
    Vec3,
    Vec3,
  ];
  const along = unit(from.map((c, i) => to[i]! - c) as unknown as Vec3);
  /** The point of the edge's line beside `point`. */
  const besideOf = (point: Vec3): Vec3 => {
    const t = dot(point.map((c, i) => c - from[i]!) as unknown as Vec3, along);
    return from.map((c, i) => c + t * along[i]!) as unknown as Vec3;
  };
  const cornersOf = (shape: Shape) =>
    subShapes(oc, shape, "VERTEX").map((end) => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(end))));
  // Nothing of the corner is farther from its edge than where the round meets the walls.
  const reach = Math.max(
    ...cornersOf(round).map((corner) => Math.hypot(...minus(corner, besideOf(corner)))),
  );
  const near = boxOf(oc, edge, reach);
  const own = faces.filter(({ ends }) => meeting.some((end) => ends.has(end)));
  return faces.every((one) => {
    if (own.includes(one) || near.IsOut(one.box)) return true;
    if (distance(oc, one.face, edge) > reach) return true;
    if (distance(oc, one.face, round) < TOUCHING) return false;
    // It's in the corner if nothing stands between it and the edge.
    return !cornersOf(one.face).some((corner) => {
      const beside = besideOf(corner);
      const way = minus(beside, corner);
      if (Math.hypot(...way) > reach) return false;
      const at = (t: number) =>
        new oc.gp_Pnt(corner[0] + way[0] * t, corner[1] + way[1] * t, corner[2] + way[2] * t);
      const path = new oc.BRepBuilderAPI_MakeEdge(at(1e-3), at(1 - 1e-3)).Edge();
      const start = new oc.BRepBuilderAPI_MakeVertex(at(0)).Vertex();
      return [round, ...own.map(({ face }) => face)].every(
        // The way runs along a wall that the corner is on, like the mouth of a hole.
        (wall) => distance(oc, start, wall) < TOUCHING || distance(oc, path, wall) > TOUCHING,
      );
    });
  });
}
/** Nearer than this, in meters, two faces touch. */
const TOUCHING = 1e-7;

/** `made` with a history that holds on to what's still there: OpenCascade calls everything a fillet doesn't touch deleted. */
function kept(oc: Oc, made: Rounded): Rounded {
  const present = new ShapeSet<true>(oc);
  for (const kind of ["FACE", "EDGE", "VERTEX"] as const)
    for (const part of subShapes(oc, made.shape, kind)) present.set(part, true);
  const { history } = made;
  return {
    shape: made.shape,
    history: { ...history, deleted: (part) => !present.has(part) && history.deleted(part) },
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
      const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
      const { Point, D1 } = curve.EvalD1((first + last) / 2);
      const other = (meeting.get(edge) ?? []).find((one) => !one.IsSame(face));
      if (!other) return [];
      const beside = normalNear(oc, other, xyz(Point)).normal;
      // How far from the edge the round starts: the walls turn by the angle between their normals.
      const cosine = Math.max(-1, Math.min(1, dot(normal, beside)));
      return [
        {
          at: xyz(Point),
          along: unit(xyz(D1)),
          half: Math.hypot(...minus(xyz(curve.Value(last)), xyz(curve.Value(first)))) / 2,
          start: radius * Math.tan(Math.acos(cosine) / 2),
        },
      ];
    });
    for (const [i, a] of lines.entries())
      for (const b of lines.slice(i + 1)) {
        if (Math.abs(dot(a.along, b.along)) < 1 - 1e-9) continue;
        const apart = a.at.map((c, k) => b.at[k]! - c) as unknown as Vec3;
        const along = dot(apart, a.along);
        // Side by side for a part of their length, not one after the other.
        if (Math.abs(along) > a.half + b.half - TOUCHING) continue;
        const width = Math.hypot(...apart.map((c, k) => c - along * a.along[k]!));
        if (width > TOUCHING && width < (a.start + b.start) * (1 - 1e-9))
          return { width, at: a.at };
      }
  }
  return null;
}
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};
