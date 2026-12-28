import {
  asPick,
  alike,
  evaluateQuery,
  inOrder,
  picksIn,
  tooMany,
  wholes,
  type QueryEnv,
} from "../geometry/Query.ts";
import { flatNormal, type Entity, type EntityAttribute } from "../geometry/Model.ts";
import type { Vec2, Vec3 } from "../geometry/Sketch.ts";
import type { Oc } from "../geometry/occt.ts";
import { UNKNOWN_WAY } from "../runtime/Errors.ts";
import type { BuiltinCall } from "../runtime/Interpreter.ts";
import type { ModelContext } from "../runtime/ModelContext.ts";
import { FsMap, untag, type FsArray, type FsValue } from "../runtime/Value.ts";
import { context } from "./args.ts";
import { stdEnum, stdTagged } from "./std.ts";

/** Argument helpers shared by the geometry builtins. Lengths arrive in meters, plain or as `ValueWithUnits`. */

/** The context's model and kernel; a runtime without a kernel stops here. */
export const kernel = (call: BuiltinCall, ctx: FsValue): { model: ModelContext; oc: Oc } => {
  const model = context(call, ctx);
  if (!model.oc)
    return call.unsupported(
      "Geometry needs the OpenCascade kernel; create the runtime with FeatureScriptRuntime.withGeometry().",
    );
  return { model, oc: model.oc };
};

/** A number, or the SI magnitude of a `ValueWithUnits`. */
export const magnitude = (call: BuiltinCall, value: FsValue, what: string): number => {
  const v = untag(value);
  if (typeof v === "number") return v;
  if (v instanceof FsMap && typeof v.getField("value") === "number")
    return v.getField("value") as number;
  return call.fail(`${what} must be a number or a length.`);
};
export const vector = <N extends 2 | 3>(
  call: BuiltinCall,
  value: FsValue,
  size: N,
  what: string,
): N extends 2 ? Vec2 : Vec3 => {
  const items = untag(value);
  if (!Array.isArray(items) || items.length !== size)
    return call.fail(`${what} must be a ${size}D vector.`);
  return (items as FsArray).map((item) => magnitude(call, item, what)) as unknown as N extends 2
    ? Vec2
    : Vec3;
};
export const normalized = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};

/** An attribute's value, unless it isn't known which it has in Onshape. */
export const readAttribute = (call: BuiltinCall, { value, unsure }: EntityAttribute): FsValue =>
  unsure ? call.unsupported(UNKNOWN_WAY) : value;

/** Stops where positions on `face` might count from another side in Onshape. */
export function needPositions(call: BuiltinCall, model: ModelContext, face: Entity) {
  if (!model.knowsPositions(face)) call.unsupported(UNKNOWN_WAY);
}

/** A `Query` that names one entity. */
export const transient = (call: BuiltinCall, entity: Entity) =>
  stdTagged(call, "query.fs", "Query", [
    ["queryType", stdEnum(call, "query.fs", "QueryType", "TRANSIENT")],
    ["transientId", entity.id],
  ]);

const queryEnv = (call: BuiltinCall, model: ModelContext, oc: Oc): QueryEnv => ({
  oc,
  state: model.geometry,
  ...(model.acceptsOutline && { acceptsOutline: model.acceptsOutline }),
  fail: call.fail,
  unsupported: call.unsupported,
  locate: (id) => model.locate(id),
  named: (id) => model.named(id),
  oriented: (edge, inPick) => model.oriented(edge, inPick),
  frameOf: (connector) => model.frameOf(connector),
  picked: (pick, found, key = pick) => {
    if (!model.picked(key, found))
      // The message goes with its feature, so it leaves the feature's id out.
      call.unsupported(
        `The pick "${pick.slice(pick.indexOf("/") + 1)}" finds nothing in the local model, so what Onshape would make isn't known.`,
      );
  },
});
export const resolve = (call: BuiltinCall, model: ModelContext, oc: Oc, query: FsValue): Entity[] =>
  evaluateQuery(queryEnv(call, model, oc), query);

/**
 * Whether a query finds things in an order that's known in Onshape: its picks name them one by one,
 * or, with `drawn`, as `qCreatedBy` finds them, for where Onshape is recorded to go by that.
 */
export function isOrdered(
  call: BuiltinCall,
  model: ModelContext,
  oc: Oc,
  query: FsValue,
  { drawn = false } = {},
): boolean {
  const env = queryEnv(call, model, oc);
  return (
    !model.exact ||
    picksIn(query).every(
      (pick) =>
        (drawn && untag(pick.query.getField("queryType")) === "CREATED_BY") ||
        inOrder(asPick(env, pick.label), pick.query),
    )
  );
}

/** The cosine of the angle between two ways that are the same: 0.0001 degrees apart. */
const SAME_WAY = 1 - 1e-12;
/**
 * Whether it's known which way what a query finds faces, for std takes the first: where a pick finds
 * several without a known order, they have to face the same way.
 */
export function isFacingKnown(call: BuiltinCall, model: ModelContext, oc: Oc, query: FsValue) {
  if (!model.exact) return true;
  const env = queryEnv(call, model, oc);
  return picksIn(query).every((pick) => {
    const strict = asPick(env, pick.label);
    const [first, ...others] = evaluateQuery(strict, pick.query).flatMap(({ type, shape }) => {
      const normal =
        model.sketchPlane(shape)?.normal ?? (type === "FACE" ? flatNormal(oc, shape) : null);
      return normal ? [normal] : [];
    });
    const isTurned = (normal: Vec3) =>
      normal.reduce((sum, c, i) => sum + c * first![i]!, 0) < SAME_WAY;
    return !others.some(isTurned) || inOrder(strict, pick.query);
  });
}

/** How a builtin that takes one entity tells what will do. */
interface Taking {
  /** Which entities it looks at; the rest are passed over. */
  readonly fits?: (entity: Entity) => boolean;
  /** It only reads the plane of a flat face, so any of several in one plane will do. */
  readonly plane?: boolean;
  /** Any piece of one thing will do, like for the axis of a round edge (see `inOrder`). */
  readonly pieces?: boolean;
}

/**
 * The first entity a query finds that `fits`, for what takes one, like a plane or an axis. Which one
 * is first in Onshape isn't known where one of the feature's picks finds several, so a replay stops
 * there, unless any of them will do.
 */
export function resolveFirst(
  call: BuiltinCall,
  model: ModelContext,
  oc: Oc,
  query: FsValue,
  { fits = () => true, plane = false, pieces = false }: Taking = {},
): Entity | undefined {
  const env = queryEnv(call, model, oc);
  const [first, ...others] = evaluateQuery(env, query).filter(fits);
  if (!first || others.length === 0 || !model.exact) return first;
  const ids = new Set([first, ...others].map(({ id }) => id));
  for (const pick of picksIn(query)) {
    const strict = asPick(env, pick.label);
    const found = evaluateQuery(strict, pick.query).filter(({ id }) => ids.has(id));
    const things = wholes(model.geometry, found);
    const as = pick.as ?? (plane ? "PLANE" : "ONE");
    if (!alike(oc, things, as) && !inOrder(strict, pick.query, pieces))
      return call.unsupported(tooMany(pick.label, things));
  }
  return first;
}

export const idOf = (value: FsValue): readonly string[] =>
  (untag(value) as FsArray).map((part) => String(untag(part)));
