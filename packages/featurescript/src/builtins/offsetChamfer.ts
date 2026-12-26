import { signedVolume } from "./edges.ts";
import type { History } from "../geometry/Model.ts";
import { chainHistory, imagesOf } from "../geometry/Model.ts";
import { ShapeSet, subShapes, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import { distance } from "../geometry/Query.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import { fillAndCut, normalNear } from "./faceEdit.ts";

/**
 * Chamfers the way Onshape sizes them, by offsetting faces. Move both faces inward by the width:
 * where they cross, drop back square onto each face, and join the two points. Where the faces meet
 * square that's the width along each; where they don't, or the angle changes along the edge, it
 * isn't, and OpenCascade's own chamfer (which measures along the faces) comes out another shape.
 *
 * Checked against points recorded along chamfers of round holes in cylinders: the rule is exact
 * (0.01 um) at even steps round the edge. Between those Onshape's own surface, a spline through them,
 * strays up to 4.3 um from it; this one, through more of them, stays within 1 um or isn't built.
 */

interface Made {
  readonly shape: Shape;
  readonly history: History;
}

/** Points the surface is built through, all round the edge. */
const STEPS = 32;
/** How far the cut runs past both faces, as a part of the chamfer's own breadth. */
const PAST = 0.05;
/**
 * How far a face's parameters go for each meter along it. OpenCascade's search for the nearest point
 * uses slopes of a fixed size, so it goes astray on a face measured from 0 to 1 across a millimeter.
 * Between 0.7 and 1 it found every point tried, on holes 2.7 to 20 mm in radius; from 1.1 it didn't.
 */
const PACE = 0.8;
/** How far the surface may be off the rule between its points, in meters. */
const ASTRAY = 1e-6;
/** Off a face by less than this, in meters, is on it. */
const ON = 1e-7;
/** How exactly the offset faces' crossing is found, in meters. */
const SETTLED = 1e-10;

const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const plus = (a: Vec3, b: Vec3, t = 1): Vec3 => [a[0] + t * b[0], a[1] + t * b[1], a[2] + t * b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Where the chamfer's section at `at`, a point on the edge, touches each face; null if it can't. */
function touching(oc: Oc, one: Shape, other: Shape, at: Vec3, width: number) {
  let middle = at;
  for (let i = 0; i < 30; i++) {
    const [p, q] = [normalNear(oc, one, middle), normalNear(oc, other, middle)];
    const depth = ({ normal, nearest }: typeof p) => dot(minus(nearest, middle), normal);
    const [a, b] = [width - depth(p), width - depth(q)];
    if (Math.abs(a) < SETTLED && Math.abs(b) < SETTLED)
      return { feet: [p.nearest, q.nearest] as const, normals: [p.normal, q.normal] as const };
    // Step in the plane of both normals so each face ends up `width` away: the step is x p + y q.
    const c = dot(p.normal, q.normal);
    const square = 1 - c * c;
    if (square < 1e-6) return null;
    const [x, y] = [(-a + c * b) / square, (-b + c * a) / square];
    middle = plus(plus(middle, p.normal, x), q.normal, y);
  }
  return null;
}

/** `solid` chamfered along `edge`, a whole convex loop between two faces; null when it can't be. */
function offsetChamfer(oc: Oc, solid: Shape, edge: Shape, width: number): Made | null {
  if (!oc.BRep_Tool.IsClosed(edge)) return null;
  const faces = subShapes(oc, solid, "FACE").filter((face) =>
    subShapes(oc, face, "EDGE").some((candidate) => candidate.IsSame(edge)),
  );
  const [one, other] = faces;
  if (!one || !other || faces.length > 2) return null;
  const curve = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge));
  const [first, last] = [curve.FirstParameter(), curve.LastParameter()];
  // Each step's section: a triangle over the corner, its long side on the chamfer and a little past.
  const corners: [Vec3[], Vec3[], Vec3[]] = [[], [], []];
  const sectionAt = (step: number) => {
    const at = xyz(curve.Value(first + ((last - first) * step) / STEPS));
    const section = touching(oc, one, other, at, width);
    return section && { at, ...section };
  };
  for (let i = 0; i < STEPS; i++) {
    const section = sectionAt(i);
    if (!section) return null;
    const { at } = section;
    const [p, q] = section.feet;
    // A chamfer too wide for its faces would end past them; what Onshape makes of that isn't known.
    if (offFace(oc, one, p) > ON || offFace(oc, other, q) > ON) return null;
    const across = minus(q, p);
    const out = plus(section.normals[0], section.normals[1]);
    // Convex: the corner stands out past the chamfer, on the side both faces face.
    if (dot(minus(at, p), out) <= 0) return null;
    corners[0].push(plus(p, across, -PAST));
    corners[1].push(plus(q, across, PAST));
    corners[2].push(plus(at, out, width));
  }
  const strips = ruledLoops(oc, corners);
  // Halfway between the points it goes through is where it's farthest off.
  for (let i = 0; i < STEPS; i++) {
    const feet = sectionAt(i + 0.5)?.feet;
    if (!feet || feet.some((foot) => offFace(oc, strips[0]!, foot) > ASTRAY)) return null;
  }
  const sewing = new oc.BRepBuilderAPI_Sewing(1e-6, true, true, true, false);
  for (const face of strips) sewing.Add(face);
  sewing.Perform(new oc.Message_ProgressRange());
  const [shell, ...more] = subShapes(oc, sewing.SewedShape(), "SHELL");
  if (!shell || more.length || !oc.BRep_Tool.IsClosed(shell)) return null;
  const ring = new oc.BRepBuilderAPI_MakeSolid(oc.TopoDS.Shell(shell)).Solid();
  const volume = signedVolume(oc, ring);
  if (volume === null) return null;
  const cut = fillAndCut(oc, solid, [], [volume < 0 ? ring.Reversed() : ring]);
  if (!cut || subShapes(oc, cut.shape, "SOLID").length !== 1) return null;
  // One face more than before, on the ring's long side, and every other still there: a cut that
  // missed, or took a neighbour away, leaves something else.
  const before = subShapes(oc, solid, "FACE");
  const after = subShapes(oc, cut.shape, "FACE");
  const known = new ShapeSet<true>(oc);
  for (const face of before) {
    const images = imagesOf(cut.history, face);
    if (images.length !== 1) return null;
    known.set(images[0]!, true);
  }
  const made = after.filter((face) => !known.has(face));
  if (made.length !== 1 || after.length !== before.length + 1) return null;
  // It lies between the two faces and nothing else: a small hole at its edge would show here.
  const sides = new ShapeSet<true>(oc);
  for (const face of [one, other]) sides.set(imagesOf(cut.history, face)[0]!, true);
  const rim = new ShapeSet<true>(oc);
  for (const side of subShapes(oc, made[0]!, "EDGE")) rim.set(side, true);
  const beside = after.filter(
    (face) => !face.IsSame(made[0]!) && subShapes(oc, face, "EDGE").some((side) => rim.has(side)),
  );
  if (beside.length !== 2 || !beside.every((face) => sides.has(face))) return null;
  if (!measurable(oc, made[0]!, strips[0]!)) return null;
  return {
    shape: cut.shape,
    history: {
      ...cut.history,
      generated: (shape) => (shape.IsSame(edge) ? made : cut.history.generated(shape)),
    },
  };
}

const offFace = (oc: Oc, face: Shape, [x, y, z]: Vec3) =>
  distance(oc, new oc.BRepBuilderAPI_MakeVertex(new oc.gp_Pnt(x, y, z)).Vertex(), face);

/**
 * Whether `face` is part of `strip`, by points all over it that OpenCascade also finds on both again.
 * Where its search goes astray nothing measured on the face would hold.
 */
function measurable(oc: Oc, face: Shape, strip: Shape): boolean {
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(face), true);
  const { UMin, UMax, VMin, VMax } = oc.BRepTools.UVBounds(oc.TopoDS.Face(face));
  const under = oc.BRep_Tool.Surface(oc.TopoDS.Face(face));
  const rows = STEPS + 1;
  return Array.from({ length: rows }, (_, i) => UMin + ((UMax - UMin) * (i + 0.5)) / rows).every(
    (u, i) => {
      const point = surface.Value(u, VMin + (VMax - VMin) * [0.2, 0.5, 0.8][i % 3]!);
      // A search holds megabytes of the kernel's memory until it's freed.
      const search = new oc.GeomAPI_ProjectPointOnSurf(point, under);
      const found = search.NbPoints() > 0 && search.LowerDistance() < ON;
      search.delete();
      return found && offFace(oc, face, xyz(point)) < ON && offFace(oc, strip, xyz(point)) < ON;
    },
  );
}

/** `solid` chamfered along `edges`, each a whole loop; null when one can't be. */
export function offsetChamfers(
  oc: Oc,
  solid: Shape,
  edges: readonly Shape[],
  width: number,
): Made | null {
  return edges.reduce<Made | null>(
    (made, edge) => {
      const now = made ? imagesOf(made.history, edge) : [];
      const next = made && now.length === 1 ? offsetChamfer(oc, made.shape, now[0]!, width) : null;
      return made && next
        ? { shape: next.shape, history: chainHistory(made.history, next.history) }
        : null;
    },
    { shape: solid, history: { deleted: () => false, modified: () => [], generated: () => [] } },
  );
}

/**
 * Smooth loops through as many points each, and the ruled faces from each loop to the next and back to
 * the first. Both ways, a face's parameters are how far along it is in meters, times `PACE`.
 */
function ruledLoops(oc: Oc, loops: readonly (readonly Vec3[])[]): Shape[] {
  const count = loops[0]!.length;
  const [ring] = loops;
  const step =
    (PACE * ring!.reduce((sum, p, i) => sum + Math.hypot(...minus(p, ring!.at(i - 1)!)), 0)) /
    count;
  const curves = loops.map((points) => {
    const array = new oc.NCollection_Array1_gp_Pnt(1, count);
    points.forEach((p, i) => array.SetValue(i + 1, new oc.gp_Pnt(...p)));
    const at = new oc.NCollection_Array1_double(1, count + 1);
    for (let i = 0; i <= count; i++) at.SetValue(i + 1, i * step);
    const through = new oc.GeomAPI_Interpolate(
      new oc.NCollection_HArray1_gp_Pnt(array),
      new oc.NCollection_HArray1_double(at),
      true,
      1e-9,
    );
    through.Perform();
    return through.Curve();
  });
  return loops.map((points, k) => {
    const [a, b] = [curves[k]!, curves[(k + 1) % loops.length]!];
    const others = loops[(k + 1) % loops.length]!;
    const breadth =
      (PACE * points.reduce((sum, p, i) => sum + Math.hypot(...minus(p, others[i]!)), 0)) / count;
    const poles = new oc.NCollection_Array2_gp_Pnt(1, a.NbPoles(), 1, 2);
    for (let i = 1; i <= a.NbPoles(); i++) {
      poles.SetValue(i, 1, a.Pole(i));
      poles.SetValue(i, 2, b.Pole(i));
    }
    const knots = new oc.NCollection_Array1_double(1, a.NbKnots());
    const mults = new oc.NCollection_Array1_int(1, a.NbKnots());
    for (let i = 1; i <= a.NbKnots(); i++) {
      knots.SetValue(i, a.Knot(i));
      mults.SetValue(i, a.Multiplicity(i));
    }
    const [acrossKnots, acrossMults] = [
      new oc.NCollection_Array1_double(1, 2),
      new oc.NCollection_Array1_int(1, 2),
    ];
    [0, breadth].forEach((knot, i) => {
      acrossKnots.SetValue(i + 1, knot);
      acrossMults.SetValue(i + 1, 2);
    });
    const surface = new oc.Geom_BSplineSurface(
      poles,
      knots,
      acrossKnots,
      mults,
      acrossMults,
      a.Degree(),
      1,
      true,
      false,
    );
    return new oc.BRepBuilderAPI_MakeFace(surface, 1e-9).Face();
  });
}
