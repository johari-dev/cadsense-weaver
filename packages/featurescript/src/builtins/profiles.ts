import {
  chainHistory,
  historyOf,
  imagesOf,
  type Entity,
  type EntityType,
  type GeometryState,
  type History,
  type Origin,
} from "../geometry/Model.ts";
import { fromList, ShapeSet, subShapes, toList, type Oc, type Shape } from "../geometry/occt.ts";
import { distance } from "../geometry/Query.ts";
import { connectedGroups, edgePoints, unifyKeeping } from "./faceEdit.ts";

/** A planar face to sweep into a solid, and the entities each of its edges and corners came from. */
export interface Profile {
  readonly face: Shape;
  readonly ids: ShapeSet<readonly string[]>;
}

/**
 * The faces an extrude or revolve sweeps, simplified as Onshape does: regions that share an edge
 * become one face (extruding a sketch's disc and the ring around it makes one cylinder), and the
 * pieces a sketch curve was cut into become one edge again where nothing between them is left.
 * Null when OpenCascade can't.
 */
export function profilesOf(
  oc: Oc,
  state: GeometryState,
  faces: readonly Entity[],
): Profile[] | null {
  const bodies = new Set(faces.map((face) => face.body));
  const ids = new ShapeSet<string>(oc);
  for (const entity of state.entities.values())
    if ((entity.type === "EDGE" || entity.type === "VERTEX") && bodies.has(entity.body))
      ids.set(entity.shape, entity.id);
  /** What an edge was cut from: a region's edge by its sketch curves, any other by itself. */
  const curveOf = (id: string) => {
    const [origin] = state.origins.get(id) ?? [];
    return origin?.kind === "IMPRINT" ? origin.from.join() : id;
  };
  const profiles: Profile[] = [];
  const groups = connectedGroups(
    oc,
    faces.map((face) => face.shape),
  );
  for (const group of groups) {
    let raw = group[0]!;
    let history: History = { deleted: () => false, modified: () => [], generated: () => [] };
    if (group.length > 1) {
      const fuse = new oc.BRepAlgoAPI_Fuse();
      fuse.SetArguments(toList(oc, group.slice(0, 1)));
      fuse.SetTools(toList(oc, group.slice(1)));
      fuse.SetNonDestructive(true);
      fuse.Build(new oc.Message_ProgressRange());
      if (fuse.HasErrors()) return null;
      raw = fuse.Shape();
      history = historyOf(oc, fuse);
    }
    /** What the profiles' edges and vertices became in `images`, by the ids they had. */
    const trace = (images: History) => {
      const traced = new ShapeSet<string[]>(oc);
      for (const face of group)
        for (const kind of ["EDGE", "VERTEX"] as const)
          for (const part of subShapes(oc, face, kind)) {
            const id = ids.get(part);
            for (const image of id ? imagesOf(images, part) : [])
              traced.set(image, [...new Set([...(traced.get(image) ?? []), id!])]);
          }
      return traced;
    };
    const rawIds = trace(history);
    // Two pieces of one curve join; where the curve changes, the corner stays.
    const curvesAt = new ShapeSet<Set<string>>(oc);
    // An edge between two of the regions goes away, so it doesn't make a corner where it ends.
    const uses = new ShapeSet<number>(oc);
    for (const face of subShapes(oc, raw, "FACE"))
      for (const edge of subShapes(oc, face, "EDGE")) uses.set(edge, (uses.get(edge) ?? 0) + 1);
    for (const edge of subShapes(oc, raw, "EDGE").filter((edge) => uses.get(edge) === 1))
      for (const vertex of subShapes(oc, edge, "VERTEX"))
        curvesAt.set(
          vertex,
          new Set([...(curvesAt.get(vertex) ?? []), (rawIds.get(edge) ?? []).map(curveOf).join()]),
        );
    const corners = subShapes(oc, raw, "VERTEX").filter((v) => (curvesAt.get(v)?.size ?? 0) > 1);
    const joined = unifyKeeping(oc, raw, corners);
    if (!joined) return null;
    const joinedIds = trace(chainHistory(history, joined.history));
    for (const face of subShapes(oc, joined.shape, "FACE")) profiles.push({ face, ids: joinedIds });
  }
  return profiles;
}

/** An OpenCascade sweep (`BRepPrimAPI_MakePrism`, `BRepPrimAPI_MakeRevol`), asked what it made. */
interface Sweep {
  Shape(): Shape;
  FirstShape(shape: Shape): Shape;
  LastShape(shape: Shape): Shape;
  Generated(shape: Shape): Parameters<typeof fromList>[1];
}

/**
 * How `sweep` made each part of its solid from `profile`, for `NewBody.origin`. `placed` gives the
 * swept copy of a profile's part; `closed` is a full turn, which has no caps, and `reversed` a
 * sweep whose first section is the operation's end.
 */
export function sweptOrigins(
  oc: Oc,
  profile: Profile,
  placed: (shape: Shape) => Shape,
  sweep: Sweep,
  { closed = false, reversed = false } = {},
): (shape: Shape, type: EntityType) => Pick<Origin, "kind" | "from"> | undefined {
  const origins = new ShapeSet<Pick<Origin, "kind" | "from">>(oc);
  const edges = subShapes(oc, profile.face, "EDGE");
  const all = [...new Set(edges.flatMap((edge) => profile.ids.get(edge) ?? []))];
  const [first, last] = reversed ? (["END", "START"] as const) : (["START", "END"] as const);
  const mark = (part: Shape, from: readonly string[]) => {
    const copy = placed(part);
    for (const made of fromList(oc, sweep.Generated(copy)))
      origins.set(made, { kind: "SWEPT", from });
    if (closed) return;
    origins.set(sweep.FirstShape(copy), { kind: first, from });
    origins.set(sweep.LastShape(copy), { kind: last, from });
  };
  mark(profile.face, all);
  for (const edge of edges) mark(edge, profile.ids.get(edge) ?? []);
  for (const vertex of subShapes(oc, profile.face, "VERTEX"))
    mark(vertex, profile.ids.get(vertex) ?? []);
  // OpenCascade doesn't own up to a disc turned from an edge that ends on the axis. Every swept face
  // holds the edge it came from, so a face left over belongs to the one edge lying on it.
  for (const face of subShapes(oc, sweep.Shape(), "FACE")) {
    if (origins.has(face)) continue;
    const on = edges.filter((edge) =>
      edgePoints(oc, placed(edge), 5).every((point) => {
        const at = new oc.BRepBuilderAPI_MakeVertex(new oc.gp_Pnt(...point)).Vertex();
        return distance(oc, at, face) < 1e-9;
      }),
    );
    if (on.length === 1) origins.set(face, { kind: "SWEPT", from: profile.ids.get(on[0]!) ?? [] });
  }
  return (shape, type) => (type === "BODY" ? { kind: "SWEPT", from: all } : origins.get(shape));
}
