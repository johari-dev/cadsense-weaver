import { EdgeWalk, isReversed } from "../builtins/edges.ts";
import { flatNormal, type Entity } from "../geometry/Model.ts";
import { surfaceKind, xyz, type Oc } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import type { ModelContext } from "./ModelContext.ts";
import { equals, FsMap, untag, type FsValue } from "./Value.ts";

/**
 * Which way Onshape runs an edge of a part isn't known here. A feature that asked is run again with
 * those edges taken the other way round. Only when it comes out the same is it Onshape's.
 */

/**
 * The sets of `ids` to turn round: all of them, and enough others that any two are taken opposite ways
 * once, so what hangs on one against another shows as well.
 */
export function turnings(ids: readonly string[]): ReadonlySet<string>[] {
  const bits = Math.ceil(Math.log2(ids.length));
  return [
    new Set(ids),
    ...Array.from({ length: bits }, (_, bit) => new Set(ids.filter((_id, i) => (i >> bit) & 1))),
  ];
}

/** How near two results are to be the same: lengths in meters, and the roots of areas and volumes. */
const SAME = 1e-7;
/** Whether two values are the same, but for rounding in their numbers. */
function sameValue(one: FsValue, other: FsValue): boolean {
  const [a, b] = [untag(one), untag(other)];
  if (typeof a === "number" && typeof b === "number")
    return a === b || Math.abs(a - b) <= SAME * Math.max(1, Math.abs(a));
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (a instanceof FsMap && b instanceof FsMap) {
    const entries = a.entries();
    return (
      entries.length === b.entries().length &&
      entries.every(([key, item]) => sameValue(item, b.get(key)))
    );
  }
  return equals(a, b);
}

/** Directions around which the moments of inertia tell all of them. */
const AXES: readonly Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [0, 1, 1],
  [1, 0, 1],
];
/** What an entity is, by numbers that don't mind how OpenCascade built it, and which way it faces. */
function measured(oc: Oc, entity: Entity): readonly number[] {
  const { type, shape, frame, bodyType } = entity;
  if (type === "VERTEX")
    return [
      ...xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(shape))),
      ...(frame ? [...frame.xAxis, ...frame.zAxis] : []),
    ];
  const props = new oc.GProp_GProps();
  const root = type === "EDGE" ? 1 : type === "FACE" || bodyType === "SHEET" ? 1 / 2 : 1 / 3;
  if (type === "EDGE" || bodyType === "WIRE")
    oc.BRepGProp.LinearProperties(shape, props, false, false);
  else if (type === "FACE" || bodyType === "SHEET")
    oc.BRepGProp.SurfaceProperties(shape, props, false, false);
  else if (bodyType === "SOLID") oc.BRepGProp.VolumeProperties(shape, props, false, false, false);
  else return [];
  const mass = Math.abs(props.Mass());
  const center = props.CentreOfMass();
  const numbers = [
    mass ** root,
    ...xyz(center),
    // How it's spread around its center tells it from its mirror image.
    ...AXES.map((axis) => props.RadiusOfGyration(new oc.gp_Ax1(center, new oc.gp_Dir(...axis)))),
  ];
  if (type !== "FACE" || bodyType === "SOLID") return numbers;
  // A surface or plane has a side of its own, and a plane its x.
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
  if (surfaceKind(surface) === "Plane")
    return [
      ...numbers,
      ...flatNormal(oc, shape)!,
      ...(entity.construction ? xyz(surface.Plane().Position().XDirection()) : []),
    ];
  const signed = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape, signed, false, false, false);
  return [...numbers, Math.cbrt(signed.Mass())];
}

/**
 * Whether two runs of a feature from `before` came out the same: what it made or changed, by which
 * operation, and the variables it set. If so, the curves in `one` that run the other way in `other`.
 */
export function sameResult(
  oc: Oc,
  before: ModelContext,
  one: ModelContext,
  other: ModelContext,
): { readonly turned: readonly string[] } | null {
  const changes = (model: ModelContext) => {
    const groups = new Map<string, { entity: Entity; numbers: readonly number[] }[]>();
    for (const [id, entity] of model.geometry.entities) {
      if (before.geometry.entities.get(id) === entity) continue;
      const key = [entity.type, entity.bodyType, entity.construction, ...entity.createdBy].join();
      groups.set(key, [...(groups.get(key) ?? []), { entity, numbers: measured(oc, entity) }]);
    }
    const gone = [...before.geometry.entities.keys()].filter(
      (id) => !model.geometry.entities.has(id),
    );
    return { groups, gone };
  };
  const [a, b] = [changes(one), changes(other)];
  if (a.gone.join() !== b.gone.join() || a.groups.size !== b.groups.size) return null;
  if (!sameValue(one.variables(), other.variables())) return null;
  const turned: string[] = [];
  for (const [key, mine] of a.groups) {
    const theirs = [...(b.groups.get(key) ?? [])];
    if (theirs.length !== mine.length) return null;
    for (const { entity, numbers } of mine) {
      const at = theirs.findIndex(({ numbers: found }) =>
        numbers.every((n, i) => Math.abs(n - found[i]!) < SAME),
      );
      if (at < 0) return null;
      const [match] = theirs.splice(at, 1);
      if (entity.type !== "EDGE" || entity.bodyType !== "WIRE") continue;
      const [p, q] = [entity, match!.entity].map(({ shape }) => {
        const walk = new EdgeWalk(oc, shape, isReversed(shape));
        return walk.at(walk.parameter(1 / 4, false)).point;
      });
      if (p!.some((c, i) => Math.abs(c - q![i]!) > SAME)) turned.push(entity.id);
    }
  }
  return { turned };
}
