import type { Vec3 } from "../geometry/Sketch.ts";
import type { BuiltinImpl } from "../runtime/Interpreter.ts";
import { map } from "./args.ts";
import { planeOf } from "./construction.ts";
import { stdPlane } from "./std.ts";
import type { StdBuiltinName } from "./stdBuiltinNames.generated.ts";

/** Normals that come back exact, however the face's own is rounded. */
const AXES: readonly Vec3[] = [
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
];

/**
 * The x axis Onshape gives a face's coordinate system: a world axis flattened onto the plane, picked
 * by the way the normal mostly points. Facing up or down it's +X, and sideways the axis to the
 * right as you look at the face. Of equal components, y decides before x and x before z.
 *
 * Onshape doesn't document this. It fits its answers for 16 normals (every axis, leaning ones and
 * ties) and the sketches of three recorded parts.
 */
function canonicalX(normal: Vec3): Vec3 {
  const [x, y, z] = normal;
  const [ax, ay, az] = [Math.abs(x) + TIE, Math.abs(y) + 2 * TIE, Math.abs(z)];
  const along: Vec3 =
    az > ax && az > ay ? [1, 0, 0] : ay > ax ? [-Math.sign(y), 0, 0] : [0, Math.sign(x), 0];
  const out = along[0] * x + along[1] * y;
  const flat = [along[0] - out * x, along[1] - out * y, -out * z] as const;
  const size = Math.hypot(...flat);
  return [flat[0] / size + 0, flat[1] / size + 0, flat[2] / size + 0];
}
/** How close two components of a unit normal are to count as equal. */
const TIE = 1e-9;

/** std's `TOLERANCE.zeroAngle`, in radians. */
const ZERO_ANGLE = 1e-11;

/** True when unit vectors `a` and `b` point the same way, as std's `parallelVectors` tests it. */
const sameDirection = (a: Vec3, b: Vec3) =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > 0 &&
  Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]) <
    ZERO_ANGLE;

export const PLANE_BUILTINS = {
  /**
   * The plane of a face coplanar with `plane`: same origin and normal, canonical x axis. `newSketch`
   * uses it to orient a sketch on a face.
   */
  alignCanonically: ([, args], call) => {
    const value = map(call, args, "definition").getField("plane");
    const { origin, normal } = planeOf(call, value, "plane");
    const facing = AXES.find((axis) => sameDirection(axis, normal)) ?? normal;
    return stdPlane(call, origin, facing, canonicalX(facing));
  },
} satisfies Partial<Record<StdBuiltinName, BuiltinImpl>>;
