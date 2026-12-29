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
import { distance, seamCuts } from "../geometry/Query.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import { reversedInFace } from "./edges.ts";
import { normalNear, seatSeams } from "./faceEdit.ts";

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
    for (const edge of edges) {
      const selected = oc.TopoDS.Edge(edge);
      fillet.Add(radius, selected);
      // The strict attempts need a generated face for every upright edge.
      // Add ignores smooth joins, so only the fallback can use this selection.
      if (length && !fillet.Contour(selected)) throw new Error("No contour for this edge.");
    }
    return { shape: fillet.Shape(), history: historyOf(oc, fillet) };
  };
  const corners = uprightAmong(oc, shape, edges);
  const bossed = corners.filter((corner) => isBetweenBosses(oc, corner));
  if (bossed.length > 0) {
    const first = roundBetweenBosses(oc, shape, bossed, radius);
    const others = edges.flatMap((edge) =>
      bossed.some((corner) => corner.edge.IsSame(edge)) ? [] : imagesOf(first.history, edge),
    );
    if (others.length === 0) return first;
    // Each step's own history is put right before they're joined: what's lost there stays lost.
    const second = kept(oc, roundEdges(oc, first.shape, others, radius));
    return { shape: second.shape, history: chainHistory(first.history, second.history) };
  }
  if (corners.length < edges.length) {
    // OpenCascade's round there would be freeform, and pass for something else than a cylinder.
    if (cornersOf(oc, shape, edges).some((corner) => isBetweenBosses(oc, corner)))
      throw new Error("A round between two round walls ends where it isn't built exactly.");
    return round(shape, edges, radius, null);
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
    uprightAmong(oc, large.shape, enlarged),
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
 * A corner between two round walls, seen along its edge from the edge's start: each wall's middle,
 * and whether the corner sticks out. Null for walls that aren't both round, or meet smoothly.
 */
function betweenBosses(oc: Oc, { edge, walls }: Corner) {
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
  if (curveKind(curve) !== "Line") return null;
  const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
  const [from, to] = [xyz(curve.Value(first)), xyz(curve.Value(last))];
  const along = unit(minus(to, from));
  const sides = walls.flatMap((wall) => {
    const cylinder = cylinderIn(oc, wall);
    if (!cylinder) return [];
    const away = minus(xyz(cylinder.Axis().Location()), from);
    const middle = minus(away, scale(along, dot(away, along)));
    const { normal } = normalNear(oc, wall, xyz(curve.Value((first + last) / 2)));
    return [{ wall, middle, radius: cylinder.Radius(), normal }];
  });
  const [one, other] = sides;
  if (!one || !other) return null;
  const way = scale(along, reversedInFace(oc, other.wall, edge) ? -1 : 1);
  const turn = dot(one.normal, cross(other.normal, way));
  if (Math.abs(turn) < 1e-6) return null;
  return { from, along, length: size(minus(to, from)), one, other, convex: turn < 0 };
}
const isBetweenBosses = (oc: Oc, corner: Corner) => betweenBosses(oc, corner) !== null;

/** How far behind the walls the tool of {@link roundBetweenBosses} reaches, in meters. */
const BEHIND = 1e-5;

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
  const tools = corners.map((corner) => {
    const seen = betweenBosses(oc, corner);
    if (!seen) return inexact();
    const { from, along, length, one, other, convex } = seen;
    /** 1 where the ball is outside of a wall's cylinder, -1 inside. */
    const [p, q] = [one, other].map(({ middle, normal }) =>
      dot(normal, middle) < 0 === convex ? -1 : 1,
    ) as [number, number];
    /** The place nearest the edge that's `by` from both walls, on the ball's side. */
    const meet = (by: number): Vec3 => {
      const [a, b] = [one.radius + p * by, other.radius + q * by];
      const apart = minus(other.middle, one.middle);
      const d = size(apart);
      const x = (d * d + a * a - b * b) / (2 * d);
      if (!(d > 1e-9 && a > 0 && b > 0 && a * a > x * x)) return inexact();
      const ahead = scale(apart, 1 / d);
      const aside = scale(cross(along, ahead), Math.sqrt(a * a - x * x));
      const base = plus(one.middle, scale(ahead, x));
      const [left, right] = [plus(base, aside), minus(base, aside)];
      return size(left) < size(right) ? left : right;
    };
    const center = meet(radius);
    const tip = meet(-BEHIND);
    /** Where the ball touches a wall, and right behind it. */
    const touch = ({ middle, radius: wall }: typeof one, side: number) => {
      const out = unit(minus(center, middle));
      return [wall, wall - side * BEHIND].map((by) => plus(middle, scale(out, by))) as [Vec3, Vec3];
    };
    const [[a, behindA], [b, behindB]] = [touch(one, p), touch(other, q)];
    const at = (point: Vec3) => new oc.gp_Pnt(...plus(from, point));
    const lineTo = (start: Vec3, end: Vec3) =>
      new oc.BRepBuilderAPI_MakeEdge(at(start), at(end)).Edge();
    /** The shorter arc about `middle`, with its angle. */
    const arcTo = (middle: Vec3, start: Vec3, end: Vec3) => {
      const [u, v] = [minus(start, middle), minus(end, middle)];
      const sine = dot(cross(u, v), along);
      const angle = Math.atan2(Math.abs(sine), dot(u, v));
      const frame = new oc.gp_Ax2(
        at(middle),
        new oc.gp_Dir(...scale(along, sine < 0 ? -1 : 1)),
        new oc.gp_Dir(...unit(u)),
      );
      const circle = new oc.gp_Circ(frame, size(u));
      return { edge: new oc.BRepBuilderAPI_MakeEdge(circle, 0, angle).Edge(), angle };
    };
    const inside = arcTo(center, a, b);
    // The corner lies within the ball's arc.
    const [ua, ub, ue] = [minus(a, center), minus(b, center), scale(center, -1)].map(unit) as [
      Vec3,
      Vec3,
      Vec3,
    ];
    if (Math.min(dot(ua, ue), dot(ub, ue)) <= dot(ua, ub)) return inexact();
    const outline = new oc.BRepBuilderAPI_MakeWire();
    for (const side of [
      inside.edge,
      lineTo(b, behindB),
      arcTo(other.middle, behindB, tip).edge,
      arcTo(one.middle, tip, behindA).edge,
      lineTo(behindA, a),
    ])
      outline.Add(oc.TopoDS.Edge(side));
    const solid = new oc.BRepPrimAPI_MakePrism(
      new oc.BRepBuilderAPI_MakeFace(outline.Wire(), true).Face(),
      new oc.gp_Vec(...scale(along, length)),
      false,
      true,
    ).Shape();
    const faces = sidesOf(oc, solid, along);
    const [round, ...more] = faces.filter((face) => {
      const cylinder = cylinderIn(oc, face);
      if (!cylinder || Math.abs(cylinder.Radius() - radius) > 1e-9) return false;
      const away = minus(minus(xyz(cylinder.Axis().Location()), from), center);
      return size(minus(away, scale(along, dot(away, along)))) < 1e-9;
    });
    if (!round || more.length > 0) return inexact();
    return {
      edge: corner.edge,
      convex,
      solid,
      round,
      others: faces.filter((face) => !face.IsSame(round)),
      area: radius * inside.angle * length,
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
    const next = kept(oc, { shape: result, history: { ...history, generated: () => [] } });
    made = made ? { shape: result, history: chainHistory(made.history, next.history) } : next;
    for (const { edge } of tools) {
      const [face] = rounds.has(edge) ? imagesOf(next.history, rounds.get(edge)!) : [];
      if (face) rounds.set(edge, face);
    }
  }
  if (!made) return inexact();
  // A round wall's seam may end its rim now where nothing else does.
  const seated = seatSeams(oc, made.shape, [shape]);
  const seams = seated && kept(oc, seated);
  const { modified, deleted } = seams ? chainHistory(made.history, seams.history) : made.history;
  const whole = kept(oc, {
    shape: seams?.shape ?? made.shape,
    history: {
      modified,
      deleted,
      generated: (part) => {
        const round = rounds.get(part);
        return round ? (seams ? imagesOf(seams.history, round) : [round]) : [];
      },
    },
  });
  // Where a seam couldn't move, a rim would come in pieces that Onshape doesn't have.
  const cutsOf = (solid: Shape) => {
    const cuts = seamCuts(oc, { shape: solid, bodyType: "SOLID" });
    return subShapes(oc, solid, "VERTEX")
      .filter((vertex) => cuts.has(vertex))
      .map((vertex) => xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(vertex))));
  };
  const before = cutsOf(shape);
  const isNew = (cut: Vec3) => !before.some((old) => size(minus(old, cut)) < TOUCHING);
  return isWhole(oc, shape, corners.length, whole) && !cutsOf(whole.shape).some(isNew)
    ? whole
    : inexact();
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

/** Those of `edges` that lie between two faces, with these. */
function cornersOf(oc: Oc, shape: Shape, edges: readonly Shape[]): Corner[] {
  const walls = new ShapeSet<Shape[]>(oc);
  for (const edge of edges) walls.set(edge, []);
  for (const face of subShapes(oc, shape, "FACE"))
    for (const edge of subShapes(oc, face, "EDGE")) walls.get(edge)?.push(face);
  return edges.flatMap((edge) => {
    const [one, other, ...more] = walls.get(edge) ?? [];
    return one && other && more.length === 0 ? [{ edge, walls: [one, other] }] : [];
  });
}

/**
 * Those of `edges` that are corners like a plate's pockets have: straight, each between two walls
 * that are flat or cylinders, ending on flat faces square to it, and not where another of `edges`
 * ends. A ball rolls along such an edge as a cylinder as long as the edge.
 */
function uprightAmong(oc: Oc, shape: Shape, edges: readonly Shape[]): readonly Corner[] {
  /** The edges that end at each vertex, and which way each runs; null for a curved one. */
  const ends = new ShapeSet<{ readonly edge: Shape; readonly along: Vec3 | null }[]>(oc);
  const others = new ShapeSet<true>(oc);
  for (const edge of edges) {
    const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
    const straight = curveKind(curve) === "Line";
    if (!straight) others.set(edge, true);
    const along = straight ? unit(xyz(curve.EvalD1(curve.FirstParameter()).D1)) : null;
    for (const end of subShapes(oc, edge, "VERTEX"))
      ends.set(end, [...(ends.get(end) ?? []), { edge, along }]);
  }
  for (const face of subShapes(oc, shape, "FACE")) {
    const normal = flatNormal(oc, face);
    const isWall = normal !== null || cylinderIn(oc, face) !== null;
    const along = new ShapeSet<true>(oc);
    for (const edge of subShapes(oc, face, "EDGE")) along.set(edge, true);
    for (const end of subShapes(oc, face, "VERTEX")) {
      const here = ends.get(end) ?? [];
      for (const { edge, along: way } of here) {
        // A wall it runs along, or any other face it ends on.
        const fits = along.has(edge)
          ? isWall
          : normal !== null && way !== null && Math.abs(dot(normal, way)) >= 1 - 1e-12;
        if (!fits || here.length > 1) others.set(edge, true);
      }
    }
  }
  return cornersOf(
    oc,
    shape,
    edges.filter((edge) => !others.has(edge)),
  );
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

/**
 * `made` with a history that holds on to what's still there. OpenCascade calls everything a fillet
 * doesn't touch deleted, and what was joined after a boolean, though it says what became of it.
 */
function kept(oc: Oc, made: Rounded): Rounded {
  const present = new ShapeSet<true>(oc);
  for (const kind of ["FACE", "EDGE", "VERTEX"] as const)
    for (const part of subShapes(oc, made.shape, kind)) present.set(part, true);
  const { history } = made;
  return {
    shape: made.shape,
    history: {
      ...history,
      deleted: (part) =>
        history.deleted(part) &&
        ![part, ...history.modified(part)].some((image) => present.has(image)),
    },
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
