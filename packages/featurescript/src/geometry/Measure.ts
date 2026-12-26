import type { Vec3 } from "./Sketch.ts";
import { subShapes, surfaceKind, xyz, type Oc, type Shape } from "./occt.ts";

/**
 * Volumes and areas with their centers and moments, for shapes OpenCascade's own integrals get wrong.
 * Those skip the knots of a spline: by 1% for an outline of 20 spans, threefold for one of 1,000, and
 * the error they report says nothing of it.
 *
 * Here every integral over a face becomes one along its edges (Green's theorem): the way across the
 * face, from one side to the edge, is done exactly for flat, extruded and round faces, and span by
 * span for others. Along an edge, stretches between knots are halved until two halves agree with the
 * whole. A result that doesn't settle is null.
 */
export interface Measured {
  /** Cubic meters of a solid, square meters of a surface. */
  readonly size: number;
  readonly center: Vec3;
  /** The integrals of x², y², z², xy, yz and zx from the center. */
  readonly spread: readonly number[];
}

/** Nodes and weights of an 8 point Gauss rule on [-1, 1]. */
const GAUSS = [
  [0.1834346424956498, 0.362683783378362],
  [0.525532409916329, 0.3137066458778873],
  [0.7966664774136267, 0.2223810344533745],
  [0.9602898564975363, 0.1012285362903763],
].flatMap(([x, w]) => [
  [-x!, w!],
  [x!, w!],
]) as readonly (readonly [number, number])[];
/** The same with 3 points, exact for polynomials up to the fifth degree. */
const GAUSS_3 = [
  [-Math.sqrt(3 / 5), 5 / 9],
  [0, 8 / 9],
  [Math.sqrt(3 / 5), 5 / 9],
] as const;

/** How far two halves may be from the whole, in a shape scaled to about 1. */
const AGREED = 1e-12;
/** The largest share of its size a result may be unsure of. */
const UNSURE = 1e-7;
const DEEPEST = 24;
/** Points looked at before giving up: a few seconds. */
const PATIENCE = 3_000_000;

type Sums = number[];
const COUNT = 10;
const zeros = (): Sums => new Array<number>(COUNT).fill(0);
const addTo = (sums: Sums, more: readonly number[], times = 1) => {
  for (let i = 0; i < COUNT; i++) sums[i]! += more[i]! * times;
};

/** What a point of a face, with its normal times the size of the bit around it, adds to the sums. */
type Weigh = (sums: Sums, w: number, p: Vec3, nx: number, ny: number, nz: number) => void;
/** By the divergence theorem, summed over a solid's faces. */
const inVolume: Weigh = (sums, w, [x, y, z], nx, ny, nz) => {
  sums[0]! += (w * (x * nx + y * ny + z * nz)) / 3;
  sums[1]! += (w * x * x * nx) / 2;
  sums[2]! += (w * y * y * ny) / 2;
  sums[3]! += (w * z * z * nz) / 2;
  sums[4]! += (w * x * x * x * nx) / 3;
  sums[5]! += (w * y * y * y * ny) / 3;
  sums[6]! += (w * z * z * z * nz) / 3;
  sums[7]! += (w * x * x * y * nx) / 2;
  sums[8]! += (w * y * y * z * ny) / 2;
  sums[9]! += (w * z * z * x * nz) / 2;
};
const inArea: Weigh = (sums, w, [x, y, z], nx, ny, nz) => {
  const a = w * Math.hypot(nx, ny, nz);
  sums[0]! += a;
  sums[1]! += a * x;
  sums[2]! += a * y;
  sums[3]! += a * z;
  sums[4]! += a * x * x;
  sums[5]! += a * y * y;
  sums[6]! += a * z * z;
  sums[7]! += a * x * y;
  sums[8]! += a * y * z;
  sums[9]! += a * z * x;
};

/** Faces straight along v, and faces round about an axis along u. */
const STRAIGHT = new Set(["Plane", "SurfaceOfExtrusion"]);
const ROUND = new Set(["Cylinder", "Cone", "Sphere", "Torus", "SurfaceOfRevolution"]);

class GivenUp extends Error {}

/** Adds the integral over one face to `sums`, in coordinates from `from`, `scale` times as large. */
function overFace(
  oc: Oc,
  face: Shape,
  weigh: Weigh,
  { from, scale }: { readonly from: Vec3; readonly scale: number },
  sums: Sums,
  work: { left: number; unsure: number },
): void {
  const topo = oc.TopoDS.Face(face.Oriented(oc.TopAbs_Orientation.TopAbs_FORWARD));
  const surface = new oc.BRepAdaptor_Surface(topo, false);
  const bounded = new oc.BRepAdaptor_Surface(topo, true);
  const [point, alongU, alongV] = [new oc.gp_Pnt(), new oc.gp_Vec(), new oc.gp_Vec()];
  const [spot, step] = [new oc.gp_Pnt2d(), new oc.gp_Vec2d()];
  const kind = surfaceKind(surface);
  const straight = STRAIGHT.has(kind);
  const round = ROUND.has(kind);
  const flip = String(face.Orientation()) === "TopAbs_REVERSED" ? -1 : 1;
  /** The point at (u, v) and which way it goes along u and v. */
  const at = (u: number, v: number) => {
    if (--work.left < 0) throw new GivenUp();
    surface.D1(u, v, point, alongU, alongV);
    return {
      p: [
        (point.X() - from[0]) * scale,
        (point.Y() - from[1]) * scale,
        (point.Z() - from[2]) * scale,
      ] as Vec3,
      u: [alongU.X() * scale, alongU.Y() * scale, alongU.Z() * scale] as Vec3,
      v: [alongV.X() * scale, alongV.Y() * scale, alongV.Z() * scale] as Vec3,
    };
  };
  const add = (into: Sums, w: number, p: Vec3, a: Vec3, b: Vec3) =>
    weigh(
      into,
      w,
      p,
      (a[1] * b[2] - a[2] * b[1]) * flip,
      (a[2] * b[0] - a[0] * b[2]) * flip,
      (a[0] * b[1] - a[1] * b[0]) * flip,
    );
  const smooth = oc.GeomAbs_Shape.GeomAbs_CN;
  const knotsOf = (along: "U" | "V"): number[] => {
    const count = along === "U" ? bounded.NbUIntervals(smooth) : bounded.NbVIntervals(smooth);
    const list = new oc.NCollection_Array1_double(1, count + 1);
    if (along === "U") bounded.UIntervals(list, smooth);
    else bounded.VIntervals(list, smooth);
    const knots = Array.from({ length: count + 1 }, (_, i) => list.Value(i + 1));
    list.delete();
    return knots;
  };
  const start = straight ? bounded.FirstVParameter() : bounded.FirstUParameter();

  /** The integral across the face from its side at `start` to (u, v), for a bit along the edge. */
  const across = (u: number, v: number, w: number, into: Sums, cuts: number) => {
    if (straight) {
      const { p, u: a, v: b } = at(u, start);
      const half = (v - start) / 2;
      for (const [x, weight] of GAUSS_3) {
        const t = half * (x + 1);
        add(into, w * weight * half, [p[0] + b[0] * t, p[1] + b[1] * t, p[2] + b[2] * t], a, b);
      }
      return;
    }
    if (round) {
      // Every ring is a middle and two radii, square to each other: seen from three of its points.
      const [zero, quarter, half] = [at(0, v), at(Math.PI / 2, v), at(Math.PI, v)];
      const ring = (a: Vec3, b: Vec3, c: Vec3) =>
        [0, 1, 2].map((i) => {
          const middle = (a[i]! + c[i]!) / 2;
          return [middle, a[i]! - middle, b[i]! - middle] as const;
        });
      const [place, rise] = [ring(zero.p, quarter.p, half.p), ring(zero.v, quarter.v, half.v)];
      const pieces = Math.max(1, Math.ceil(Math.abs(u - start) / (Math.PI / 2)));
      const size = (u - start) / pieces / 2;
      for (let i = 0; i < pieces; i++)
        for (const [x, weight] of GAUSS) {
          const angle = start + size * (2 * i + 1 + x);
          const [c, s] = [Math.cos(angle), Math.sin(angle)];
          const p = place.map(([m, a, b]) => m + a * c + b * s) as unknown as Vec3;
          const a = place.map(([, a, b]) => b * c - a * s) as unknown as Vec3;
          const b = rise.map(([m, a, b]) => m + a * c + b * s) as unknown as Vec3;
          add(into, w * weight * size, p, a, b);
        }
      return;
    }
    const [low, high] = [Math.min(start, u), Math.max(start, u)];
    const ends = [low, ...inner.filter((knot) => knot > low && knot < high), high];
    for (let i = 1; i < ends.length; i++) {
      const half = (ends[i]! - ends[i - 1]!) / cuts / 2;
      if (half === 0) continue;
      for (let k = 0; k < cuts; k++)
        for (const [x, weight] of GAUSS) {
          const here = at(ends[i - 1]! + half * (2 * k + 1 + x), v);
          add(into, (u < start ? -w : w) * weight * half, here.p, here.u, here.v);
        }
    }
  };
  const inner = straight || round ? [] : knotsOf("U");
  const outer = knotsOf(straight ? "U" : "V").slice(1, -1);

  const once = (cuts: number): Sums => {
    const total = zeros();
    const explorer = new oc.TopExp_Explorer(topo, oc.TopAbs_ShapeEnum.TopAbs_EDGE);
    for (; explorer.More(); explorer.Next()) {
      const edge = oc.TopoDS.Edge(explorer.Current());
      const way = { TopAbs_FORWARD: 1, TopAbs_REVERSED: -1 }[String(edge.Orientation())];
      if (!way) continue;
      const curve = new oc.BRepAdaptor_Curve2d(edge, topo);
      const along = (t: number) => {
        curve.D0(t, spot);
        return straight ? spot.X() : spot.Y();
      };
      const stretch = (a: number, b: number): Sums => {
        const sum = zeros();
        const half = (b - a) / 2;
        for (const [x, weight] of GAUSS) {
          curve.D1(a + half * (1 + x), spot, step);
          const [u, v] = [spot.X(), spot.Y()];
          // The integral over a face is that of F dv round it, or of -G du.
          const w = straight ? -step.X() : step.Y();
          if (w !== 0) across(u, v, weight * half * w, sum, cuts);
        }
        return sum;
      };
      const settle = (a: number, b: number, whole: Sums, depth: number): void => {
        const middle = (a + b) / 2;
        const [left, right] = [stretch(a, middle), stretch(middle, b)];
        let off = 0;
        for (let i = 0; i < COUNT; i++)
          off = Math.max(off, Math.abs(left[i]! + right[i]! - whole[i]!));
        if (off <= AGREED || depth >= DEEPEST) {
          addTo(total, left, way);
          addTo(total, right, way);
          if (off > AGREED) work.unsure += off;
          return;
        }
        settle(a, middle, left, depth + 1);
        settle(middle, b, right, depth + 1);
      };
      const ends = breaksOf(oc, curve, outer, along);
      for (let i = 1; i < ends.length; i++)
        settle(ends[i - 1]!, ends[i]!, stretch(ends[i - 1]!, ends[i]!), 0);
      curve.delete();
      edge.delete();
    }
    explorer.delete();
    return total;
  };
  try {
    let found = once(1);
    // Across other faces, more points have to change nothing. For a volume, 8 are already exact on the
    // polynomials of a cubic spline.
    const isExact =
      straight ||
      round ||
      (weigh === inVolume &&
        kind === "BSplineSurface" &&
        surface.UDegree() <= 3 &&
        !surface.IsURational() &&
        !surface.IsVRational());
    for (let cuts = 2; !isExact; cuts *= 2) {
      const finer = once(cuts);
      const off = Math.max(...finer.map((n, i) => Math.abs(n - found[i]!)));
      found = finer;
      if (off <= AGREED * 1e2) break;
      if (cuts >= 16) {
        work.unsure += off;
        break;
      }
    }
    addTo(sums, found);
  } finally {
    for (const one of [surface, bounded, point, alongU, alongV, spot, step]) one.delete();
  }
}

/** Where an edge's stretches end: at its own knots, and where it crosses one of the face's. */
function breaksOf(
  oc: Oc,
  curve: InstanceType<Oc["BRepAdaptor_Curve2d"]>,
  knots: readonly number[],
  along: (t: number) => number,
): number[] {
  const smooth = oc.GeomAbs_Shape.GeomAbs_CN;
  const count = curve.NbIntervals(smooth);
  const list = new oc.NCollection_Array1_double(1, count + 1);
  curve.Intervals(list, smooth);
  const own = Array.from({ length: count + 1 }, (_, i) => list.Value(i + 1));
  list.delete();
  if (knots.length === 0) return own;
  const breaks = [...own];
  const steps = count === 1 ? 8 : 2;
  for (let i = 1; i < own.length; i++)
    for (let k = 0; k < steps; k++) {
      const size = (own[i]! - own[i - 1]!) / steps;
      const [a, b] = [own[i - 1]! + size * k, own[i - 1]! + size * (k + 1)];
      const [p, q] = [along(a), along(b)];
      const [low, high] = [Math.min(p, q), Math.max(p, q)];
      for (const knot of knots) {
        if (!(knot > low && knot < high)) continue;
        // Straight in most faces, where the first guess is it.
        let [x, y] = [a, b];
        let t = a + ((knot - p) / (q - p)) * (b - a);
        for (let turn = 0; turn < 60 && Math.abs(along(t) - knot) > 1e-15; turn++) {
          if (along(t) < knot === p < q) x = t;
          else y = t;
          t = (x + y) / 2;
        }
        breaks.push(t);
      }
    }
  return breaks.sort((a, b) => a - b).filter((t, i, all) => i === 0 || t > all[i - 1]!);
}

/** A solid's volume (3) or a surface's area (2), or null if it doesn't settle. */
export function integrated(oc: Oc, shape: Shape, dimension: 2 | 3): Measured | null {
  const box = new oc.Bnd_Box();
  oc.BRepBndLib.Add(shape, box, false);
  if (box.IsVoid()) return null;
  const low = [box.GetXMin(), box.GetYMin(), box.GetZMin()];
  const high = [box.GetXMax(), box.GetYMax(), box.GetZMax()];
  box.delete();
  const from = low.map((n, i) => (n + high[i]!) / 2) as unknown as Vec3;
  const scale = 2 / Math.hypot(...low.map((n, i) => high[i]! - n));
  const sums = zeros();
  const work = { left: PATIENCE, unsure: 0 };
  try {
    for (const face of subShapes(oc, shape, "FACE"))
      overFace(oc, face, dimension === 3 ? inVolume : inArea, { from, scale }, sums, work);
  } catch (error) {
    if (error instanceof GivenUp) return null;
    throw error;
  }
  const [size, mx, my, mz, xx, yy, zz, xy, yz, zx] = sums as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (!(work.unsure <= UNSURE * Math.abs(size))) return null;
  const [cx, cy, cz] = [mx / size, my / size, mz / size];
  const spread = [
    xx - size * cx * cx,
    yy - size * cy * cy,
    zz - size * cz * cz,
    xy - size * cx * cy,
    yz - size * cy * cz,
    zx - size * cz * cx,
  ];
  return {
    size: size / scale ** dimension,
    center: [from[0] + cx / scale, from[1] + cy / scale, from[2] + cz / scale],
    spread: spread.map((n) => n / scale ** (dimension + 2)),
  };
}
