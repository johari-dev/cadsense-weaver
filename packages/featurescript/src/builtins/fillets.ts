import { chainHistory, flatNormal, historyOf, imagesOf, type History } from "../geometry/Model.ts";
import {
  curveKind,
  runOn,
  sectionOf,
  ShapeSet,
  subShapes,
  surfaceKind,
  toList,
  xyz,
  type Oc,
  type Shape,
} from "../geometry/occt.ts";
import { distance } from "../geometry/Query.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import { reversedInFace } from "./edges.ts";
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
 * and count only when they come out plain; between two round walls they're built apart, exactly. Others keep OpenCascade's own tolerances: where a round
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
  const corners = upright(oc, shape, edges);
  if (!corners) return round(shape, edges, radius, null);
  const bossed = corners.filter(({ walls }) => walls.every((wall) => cylinderIn(oc, wall)));
  if (bossed.length > 0) {
    const first = roundBetweenBosses(oc, shape, bossed, radius);
    const others = corners.flatMap(({ edge }) =>
      bossed.some((corner) => corner.edge.IsSame(edge)) ? [] : imagesOf(first.history, edge),
    );
    if (others.length === 0) return first;
    const second = roundEdges(oc, first.shape, others, radius);
    return { shape: second.shape, history: chainHistory(first.history, second.history) };
  }
  const plainly = (
    shape: Shape,
    corners: readonly Corner[],
    radius: number,
    length: number,
  ): Rounded | null => {
    try {
      const edges = corners.map(({ edge }) => edge);
      const made = kept(oc, round(shape, edges, radius, length));
      return isPlain(oc, shape, corners, radius, made) ? made : null;
    } catch {
      return null;
    }
  };
  const direct = plainly(shape, corners, radius, LENGTH);
  if (direct) return direct;
  const scaled = (shape: Shape, by: number): Rounded => {
    const scale = new oc.gp_Trsf();
    scale.SetScale(new oc.gp_Pnt(0, 0, 0), by);
    const made = new oc.BRepBuilderAPI_Transform(shape, scale, true, false);
    return { shape: made.Shape(), history: historyOf(oc, made) };
  };
  const large = scaled(shape, 1000);
  const enlarged = edges.flatMap((edge) => imagesOf(large.history, edge));
  const made = plainly(
    large.shape,
    upright(oc, large.shape, enlarged) ?? [],
    radius * 1000,
    LENGTH * 1000,
  );
  if (!made) {
    // It may still build, like a round that takes a whole wall away, but not through something else.
    const other = round(shape, edges, radius, null);
    const rooms = roomsOf(oc, shape, corners, radius, kept(oc, other));
    if (rooms.includes("taken")) throw new Error("Something else is in the way of a round.");
    return other;
  }
  const back = scaled(made.shape, 1 / 1000);
  return {
    shape: back.shape,
    history: chainHistory(chainHistory(large.history, made.history), back.history),
  };
}

const cylinderIn = (oc: Oc, face: Shape) => {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  return surfaceKind(surface) === "Cylinder" ? surface.Cylinder() : null;
};

/**
 * `shape` with upright corners between two round walls rounded; throws when that isn't exact.
 * OpenCascade makes such a round a freeform surface with freeform edges, a little off, which nothing
 * after it would know for a cylinder. But the ball's way is known: it touches both walls, so a tool
 * whose inside is that cylinder cuts the corner off, or fills it.
 */
function roundBetweenBosses(
  oc: Oc,
  shape: Shape,
  corners: readonly Corner[],
  radius: number,
): Rounded {
  const inexact = (): never => {
    throw new Error("A round between two round walls doesn't fit.");
  };
  const tools = corners.map(({ edge, walls }) => {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
    const [from, to] = [xyz(curve.Value(first)), xyz(curve.Value(last))];
    const along = unit(minus(to, from));
    const length = size(minus(to, from));
    // Seen along the edge, from the edge: each wall's middle, and which way it faces.
    const sides = walls.map((wall) => {
      const cylinder = cylinderIn(oc, wall)!;
      const away = minus(xyz(cylinder.Axis().Location()), from);
      const middle = minus(away, scale(along, dot(away, along)));
      const { normal } = normalNear(oc, wall, xyz(curve.Value((first + last) / 2)));
      return { wall, middle, radius: cylinder.Radius(), normal };
    });
    const [one, other] = sides as [(typeof sides)[number], (typeof sides)[number]];
    const way = scale(along, reversedInFace(oc, other.wall, edge) ? -1 : 1);
    const turn = dot(one.normal, cross(other.normal, way));
    if (Math.abs(turn) < 1e-6) return inexact();
    /** Whether the corner sticks out, so that the ball rolls inside the part. */
    const convex = turn < 0;
    // The ball's middle stays a radius from both walls, on the part's side or the open one.
    const [a, b] = [one, other].map(({ middle, normal, radius: wall }) => {
      const outward = dot(normal, middle) < 0;
      return wall + (outward === convex ? -radius : radius);
    }) as [number, number];
    const apart = minus(other.middle, one.middle);
    const d = size(apart);
    if (d < 1e-9 || a <= 0 || b <= 0) return inexact();
    const x = (d * d + a * a - b * b) / (2 * d);
    if (a * a <= x * x) return inexact();
    const ahead = unit(apart);
    const aside = scale(cross(along, ahead), Math.sqrt(a * a - x * x));
    const base = plus(one.middle, scale(ahead, x));
    const centers = [plus(base, aside), minus(base, aside)];
    const center = centers.reduce((p, q) => (size(q) < size(p) ? q : p));
    // From there to where it touches each wall.
    const touches = [one, other].map(({ middle, radius: wall }) =>
      minus(plus(middle, scale(unit(minus(center, middle)), wall)), center),
    ) as [Vec3, Vec3];
    const flat = unit(touches[0]);
    const upwards = cross(along, flat);
    const angleOf = (v: Vec3) => Math.atan2(dot(v, upwards), dot(v, flat));
    const [angle, corner] = [angleOf(touches[1]), angleOf(scale(center, -1))];
    if (corner * angle <= 0 || Math.abs(corner) >= Math.abs(angle)) return inexact();
    const [start, end] = angle > 0 ? [0, angle] : [angle, 0];
    const frame = new oc.gp_Ax2(
      new oc.gp_Pnt(...plus(from, center)),
      new oc.gp_Dir(...along),
      new oc.gp_Dir(...flat),
    );
    const arc = (radius: number) =>
      new oc.BRepBuilderAPI_MakeEdge(new oc.gp_Circ(frame, radius), start, end).Edge();
    const at = (radius: number, angle: number) =>
      new oc.gp_Pnt(
        ...plus(
          plus(from, center),
          plus(scale(flat, radius * Math.cos(angle)), scale(upwards, radius * Math.sin(angle))),
        ),
      );
    // Beyond the corner by a little, where there's only what's beside the walls already.
    const beyond = size(center) + 0.05 * radius;
    const inside = arc(radius);
    const outline = new oc.BRepBuilderAPI_MakeWire();
    outline.Add(inside);
    outline.Add(new oc.BRepBuilderAPI_MakeEdge(at(radius, end), at(beyond, end)).Edge());
    outline.Add(arc(beyond));
    outline.Add(new oc.BRepBuilderAPI_MakeEdge(at(beyond, start), at(radius, start)).Edge());
    const prism = new oc.BRepPrimAPI_MakePrism(
      new oc.BRepBuilderAPI_MakeFace(outline.Wire(), true).Face(),
      new oc.gp_Vec(...scale(along, length)),
      false,
      true,
    );
    const solid = prism.Shape();
    const faces = sidesOf(oc, solid, along);
    const isInside = (face: Shape) => {
      const cylinder = cylinderIn(oc, face);
      return cylinder !== null && Math.abs(cylinder.Radius() - radius) < 0.01 * radius;
    };
    const [round, ...more] = faces.filter(isInside);
    if (!round || more.length > 0) return inexact();
    return {
      edge,
      convex,
      solid,
      round,
      others: faces.filter((face) => !face.IsSame(round)),
      area: radius * Math.abs(angle) * length,
    };
  });
  const rounds = new ShapeSet<Shape>(oc);
  let made: Rounded | null = null;
  for (const convex of [true, false]) {
    const used = tools.filter((tool) => tool.convex === convex);
    if (used.length === 0) continue;
    const operation = convex ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Fuse();
    operation.SetArguments(toList(oc, [made?.shape ?? shape]));
    operation.SetTools(
      toList(
        oc,
        used.map(({ solid }) => solid),
      ),
    );
    if (runOn(oc, operation).HasErrors()) return inexact();
    // Joins what lies in one plane, like the plate's top and that of a filled corner.
    operation.SimplifyResult(true, true, 1e-9);
    const result = operation.Shape();
    const history = historyOf(oc, operation);
    const present = new ShapeSet<Shape>(oc);
    for (const face of subShapes(oc, result, "FACE")) present.set(face, face);
    const left = (face: Shape) => imagesOf(history, face).flatMap((one) => present.get(one) ?? []);
    for (const { edge, round, others, area } of used) {
      const [face, ...more] = left(round);
      // All of the round, and nothing of the tool's other sides: so nothing else was in its way.
      if (!face || more.length > 0 || others.some((other) => left(other).length > 0))
        return inexact();
      const properties = new oc.GProp_GProps();
      oc.BRepGProp.SurfaceProperties(face, properties, false, false);
      if (Math.abs(properties.Mass() - area) > 1e-6 * area) return inexact();
      rounds.set(edge, face);
    }
    const next: Rounded = { shape: result, history: { ...history, generated: () => [] } };
    made = made ? { shape: result, history: chainHistory(made.history, next.history) } : next;
    for (const { edge } of tools) {
      const [face] = rounds.has(edge) ? imagesOf(next.history, rounds.get(edge)!) : [];
      if (face) rounds.set(edge, face);
    }
  }
  if (!made) return inexact();
  const { modified, deleted } = made.history;
  const whole = kept(oc, {
    shape: made.shape,
    history: {
      modified,
      deleted,
      generated: (part) => (rounds.has(part) ? [rounds.get(part)!] : []),
    },
  });
  return isWhole(oc, shape, corners.length, whole) ? whole : inexact();
}
/** The faces of `solid` that run along unit `along`. */
function sidesOf(oc: Oc, solid: Shape, along: Vec3): Shape[] {
  return subShapes(oc, solid, "FACE").filter((face) => {
    const normal = flatNormal(oc, face);
    return !normal || Math.abs(dot(normal, along)) < 0.5;
  });
}

/** A straight edge between two walls that run along it. */
interface Corner {
  readonly edge: Shape;
  readonly walls: readonly [Shape, Shape];
}

/**
 * `edges` as corners like those of a plate's pockets, or null if one isn't: straight, each between
 * two walls that are flat or cylinders, ending on flat faces square to it, and no two meeting. A
 * ball rolls along such an edge as a cylinder as long as the edge.
 */
function upright(oc: Oc, shape: Shape, edges: readonly Shape[]): readonly Corner[] | null {
  const chosen = new ShapeSet<true>(oc);
  /** Which way the edge at each end runs. */
  const ends = new ShapeSet<Vec3>(oc);
  for (const edge of edges) {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    if (curveKind(curve) !== "Line") return null;
    const along = unit(xyz(curve.EvalD1(curve.FirstParameter()).D1));
    chosen.set(edge, true);
    for (const end of subShapes(oc, edge, "VERTEX")) {
      if (ends.has(end)) return null;
      ends.set(end, along);
    }
  }
  const walls = new ShapeSet<readonly Shape[]>(oc);
  for (const face of subShapes(oc, shape, "FACE")) {
    const along = subShapes(oc, face, "EDGE").filter((edge) => chosen.has(edge));
    const normal = flatNormal(oc, face);
    const kind = surfaceKind(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true));
    if (along.length > 0 && !normal && kind !== "Cylinder") return null;
    for (const edge of along) walls.set(edge, [...(walls.get(edge) ?? []), face]);
    // Any face an edge ends on without running along it.
    const beside = new ShapeSet<true>(oc);
    for (const edge of along)
      for (const end of subShapes(oc, edge, "VERTEX")) beside.set(end, true);
    for (const end of subShapes(oc, face, "VERTEX")) {
      const way = ends.get(end);
      if (!way || beside.has(end)) continue;
      if (!normal || Math.abs(dot(normal, way)) < 1 - 1e-12) return null;
    }
  }
  const corners = edges.flatMap((edge): Corner[] => {
    const [one, other, ...more] = walls.get(edge) ?? [];
    return one && other && more.length === 0 ? [{ edge, walls: [one, other] }] : [];
  });
  return corners.length === edges.length ? corners : null;
}

/**
 * Whether `made` is `shape` with every face still there and one new one for each of `corners`, and
 * nothing else of the shape where a corner was: OpenCascade rounds past a slot there without a word.
 */
function isPlain(
  oc: Oc,
  shape: Shape,
  corners: readonly Corner[],
  radius: number,
  made: Rounded,
): boolean {
  return (
    corners.length > 0 &&
    isWhole(oc, shape, corners.length, made) &&
    roomsOf(oc, shape, corners, radius, made).every((room) => room === "free")
  );
}

/** Whether `made` is a valid shape with every face of `shape` in one piece, and `added` more. */
function isWhole(oc: Oc, shape: Shape, added: number, made: Rounded): boolean {
  if (!new oc.BRepCheck_Analyzer(made.shape, true, false).IsValid()) return false;
  const faces = new ShapeSet<true>(oc);
  for (const face of subShapes(oc, made.shape, "FACE")) faces.set(face, true);
  const before = subShapes(oc, shape, "FACE");
  return (
    subShapes(oc, made.shape, "FACE").length === before.length + added &&
    before.every(
      (face) => imagesOf(made.history, face).filter((image) => faces.has(image)).length === 1,
    )
  );
}

/**
 * Whether anything else is where each of `corners` became a round in `made`: whether a face touches
 * the round without meeting it, a point lies between the round and where the edge was, or a face is
 * gone that wasn't all in there. It's "unknown" where the corner didn't become the one round that
 * touches both walls, or a curved face is near that isn't a cylinder.
 */
function roomsOf(
  oc: Oc,
  shape: Shape,
  corners: readonly Corner[],
  radius: number,
  made: Rounded,
): readonly ("free" | "taken" | "unknown")[] {
  const boxOf = (face: Shape) => {
    const box = new oc.Bnd_Box();
    oc.BRepBndLib.Add(face, box, false);
    return box;
  };
  const faces = subShapes(oc, made.shape, "FACE").map((face) => ({ face, box: boxOf(face) }));
  const present = new ShapeSet<true>(oc);
  for (const { face } of faces) present.set(face, true);
  const pointOf = (end: Shape): Vec3 => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(end)));
  const points = subShapes(oc, made.shape, "VERTEX").map(pointOf);
  const gone = subShapes(oc, shape, "FACE").filter(
    (face) => !imagesOf(made.history, face).some((image) => present.has(image)),
  );
  // Sizes come in meters or millimeters.
  const touching = radius * 1e-4;
  return corners.map(({ edge, walls }) => {
    const [round, ...more] = made.history.generated(edge).filter((face) => present.has(face));
    const [from, to] = subShapes(oc, edge, "VERTEX").map(pointOf);
    if (!round || more.length > 0 || !from || !to) return "unknown";
    const along = unit(minus(to, from));
    const length = dot(minus(to, from), along);
    /** `point` seen along the edge, from the edge. */
    const seen = (point: Vec3): Vec3 => {
      const away = minus(point, from);
      const t = dot(away, along);
      return [away[0] - t * along[0], away[1] - t * along[1], away[2] - t * along[2]];
    };
    // The round's middle lies as far from where it meets the walls, on the other side of them.
    const met = subShapes(oc, round, "VERTEX").map((end) => seen(pointOf(end)));
    const a = met[0];
    const b = a && met.toSorted((p, q) => size(minus(q, a)) - size(minus(p, a)))[0];
    if (!a || !b) return "unknown";
    const half = scale(minus(b, a), 0.5);
    const middle: Vec3 = [a[0] + half[0], a[1] + half[1], a[2] + half[2]];
    const beyond = Math.sqrt(radius ** 2 - dot(half, half));
    if (!(beyond > 0) || size(half) < touching) return "unknown";
    // At a right angle to the line between the two, and away from the edge.
    const square = unit(cross(along, half));
    const center = minus(middle, scale(square, -Math.sign(dot(square, middle)) * beyond));
    const sides = walls.map((wall) => {
      const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(wall), true);
      const normal = flatNormal(oc, wall);
      if (normal) return (point: Vec3) => dot(normal, point);
      const axis = seen(xyz(surface.Cylinder().Axis().Location()));
      return (point: Vec3) => size(minus(point, axis)) - surface.Cylinder().Radius();
    });
    if (sides.some((side) => Math.abs(Math.abs(side(center)) - radius) > touching))
      return "unknown";
    const reach = Math.max(size(a), size(b)) + touching;
    const within = (point: Vec3, ends: number) => {
      const t = dot(minus(point, from), along);
      if (t < -ends || t > length + ends) return false;
      const flat = seen(point);
      if (size(flat) > reach) return false;
      const out = minus(flat, center);
      if (size(out) < radius + touching) return false;
      // Between the ways to where the round meets the walls, and on its side of both.
      const [toA, toB] = [minus(a, center), minus(b, center)];
      const turn = Math.sign(dot(cross(toA, toB), along));
      return (
        dot(cross(toA, out), along) * turn > 0 &&
        dot(cross(out, toB), along) * turn > 0 &&
        sides.every((side) => side(flat) * Math.sign(side(center)) > -touching)
      );
    };
    // Where the edge ends on another part of the shape, that one keeps its corner.
    if (points.some((point) => within(point, -touching))) return "taken";
    // A round may take away a whole wall next to its own, but nothing else unless it's all in there.
    const beside = new ShapeSet<true>(oc);
    for (const wall of walls) for (const one of subShapes(oc, wall, "EDGE")) beside.set(one, true);
    const lost = gone.some(
      (face) =>
        !subShapes(oc, face, "EDGE").some((one) => beside.has(one)) &&
        !subShapes(oc, face, "VERTEX").every((end) => within(pointOf(end), touching)),
    );
    if (lost) return "taken";
    const own = new ShapeSet<true>(oc);
    for (const end of subShapes(oc, round, "VERTEX")) own.set(end, true);
    const box = boxOf(round);
    const near = faces.filter(
      (one) =>
        !box.IsOut(one.box) &&
        !one.face.IsSame(round) &&
        !subShapes(oc, one.face, "VERTEX").some((end) => own.has(end)),
    );
    // The distance alone isn't enough: it's off where a round face dips in.
    if (
      near.some(
        ({ face }) =>
          distance(oc, face, round) < touching ||
          subShapes(oc, sectionOf(oc, face, round).Shape(), "EDGE").length > 0,
      )
    )
      return "taken";
    // For a ball or another curved face neither is sure to notice.
    return near.every(({ face }) =>
      ["Plane", "Cylinder"].includes(
        surfaceKind(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true)),
      ),
    )
      ? "free"
      : "unknown";
  });
}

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
        if (width < TOUCHING || width > (a.start + b.start) * (1 - 1e-9)) continue;
        // The wall is between them, not a gap in it: there's some halfway, where they're side by side.
        const from = Math.max(-a.half, along - b.half);
        const to = Math.min(a.half, along + b.half);
        const across = minus(apart, scale(a.along, along));
        const halfway = a.at.map(
          (c, k) => c + across[k]! / 2 + (a.along[k]! * (from + to)) / 2,
        ) as unknown as Vec3;
        const there = new oc.BRepBuilderAPI_MakeVertex(new oc.gp_Pnt(...halfway)).Vertex();
        if (distance(oc, face, there) < TOUCHING) return { width, at: a.at };
      }
  }
  return null;
}
/** Nearer than this, in meters, two things touch. */
const TOUCHING = 1e-7;
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const size = (v: Vec3) => Math.hypot(...v);
const scale = (v: Vec3, by: number): Vec3 => [v[0] * by, v[1] * by, v[2] * by];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const plus = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};
