import { coneOf, EdgeWalk, isReversed } from "../builtins/edges.ts";
import { flatNormal, type Entity, type Frame } from "../geometry/Model.ts";
import { surfaceKind, xyz, type Oc, type Shape } from "../geometry/occt.ts";
import type { Vec3 } from "../geometry/Sketch.ts";
import type { ModelContext } from "./ModelContext.ts";
import { equals, FsMap, FsTagged, untag, type FsValue } from "./Value.ts";

/**
 * Which way Onshape runs an edge of a part isn't known here. A feature that asked is run again with
 * those edges taken the other way round. Only when it comes out the same is it Onshape's.
 */

/** As many sets as are tried at most. */
const MOST = 64;
/**
 * The sets of what was `asked` to turn round. Std's own code reads each edge for itself, so up to eight
 * are tried so that whatever hangs on any three of them shows, and more so that whatever hangs on two
 * does. A pick is a query, which can make anything hang on all it asks: those go through every
 * combination. Null when that's too many.
 */
export function turnings(asked: ReadonlyMap<string, boolean>): ReadonlySet<string>[] | null {
  const ids = [...asked.keys()];
  const picked = ids.filter((id) => asked.get(id));
  if (2 ** picked.length > MOST) return null;
  const others = samples(ids.filter((id) => !asked.get(id)));
  if (2 ** picked.length * others.length > MOST) return null;
  return combinations(picked)
    .flatMap((some) => others.map((more) => new Set([...more, ...some])))
    .filter(({ size }) => size > 0);
}
/** Every set of `ids`, the whole first. */
const combinations = (ids: readonly string[]): string[][] =>
  Array.from({ length: 2 ** ids.length }, (_, set) => ids.filter((_id, i) => !((set >> i) & 1)));
function samples(ids: readonly string[]): string[][] {
  if (ids.length <= 4) return combinations(ids);
  const halves =
    ids.length <= 8
      ? ids.map((id) => ids.filter((other) => other === id))
      : Array.from({ length: Math.ceil(Math.log2(ids.length)) }, (_, bit) =>
          ids.filter((_id, i) => (i >> bit) & 1),
        );
  return [[...ids], [], ...halves, ...halves.map((half) => ids.filter((id) => !half.includes(id)))];
}

/** How near two shapes are to be the same: lengths in meters, and the roots of areas and volumes. */
const SAME = 1e-7;
/** Whether two values are the same, but for the last digits. What reads one could make much of less. */
function sameValue(one: FsValue, other: FsValue): boolean {
  // A vector isn't a plain array, though it holds the same.
  if (one instanceof FsTagged !== other instanceof FsTagged) return false;
  if (one instanceof FsTagged && other instanceof FsTagged && one.tag !== other.tag) return false;
  const [a, b] = [untag(one), untag(other)];
  if (typeof a === "number" && typeof b === "number")
    return a === b || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a));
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
  const { type, shape, bodyType } = entity;
  if (type === "VERTEX") return [...xyz(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(shape)))];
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
    // Around itself a line's is the root of a rounding error, which may be below zero.
    ...AXES.map(
      (axis) => props.RadiusOfGyration(new oc.gp_Ax1(center, new oc.gp_Dir(...axis))) || 0,
    ),
  ];
  if (type !== "FACE") return numbers;
  const surface = new oc.BRepAdaptor_Surface(oc.TopoDS.Face(shape), true);
  const kind = surfaceKind(surface);
  // What reads a flat or round face's coordinate system goes by where OpenCascade put it: compared as a
  // direction, which tells a turn far too small to move anything. Which way a round one's positions
  // turn is `somewhereOn`'s.
  if (kind === "Plane" || kind === "Cylinder") {
    const position = kind === "Plane" ? surface.Plane().Position() : surface.Cylinder().Position();
    numbers.push(...xyz(position.Location()), ...xyz(position.XDirection()));
  }
  // The binding doesn't have a cone's.
  if (kind === "Cone") {
    const { apex, x } = coneOf(oc, shape);
    numbers.push(...apex, ...x);
  }
  if (bodyType === "SOLID") return numbers;
  // A surface or plane has a side of its own.
  if (kind === "Plane") return [...numbers, ...flatNormal(oc, shape)!];
  const signed = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape, signed, false, false, false);
  return [...numbers, Math.cbrt(signed.Mass())];
}

/** A position on a face that isn't the same from any other side, as its evaluators count. */
function somewhereOn(oc: Oc, shape: Shape): Vec3 {
  const face = oc.TopoDS.Face(shape);
  const { UMin, UMax, VMin, VMax } = oc.BRepTools.UVBounds(face);
  const [u, v] = [UMin + 0.25 * (UMax - UMin), VMin + 0.35 * (VMax - VMin)];
  return xyz(new oc.BRepAdaptor_Surface(face, true).Value(u, v));
}

/** What a second run of a feature had the other way round, though it came out the same. */
interface Same {
  /** Curves by themselves that ran the other way. */
  readonly turned: readonly string[];
  /** Mate connectors, body and point, that pointed another way, and how. */
  readonly frames: ReadonlyMap<string, Pick<Frame, "xAxis" | "zAxis">>;
  /** Faces on which the same position is somewhere else. */
  readonly faces: readonly string[];
  /** Operations that were given something else, by their key, like a full turn's axis. */
  readonly operations: readonly string[];
  /** Which attributes of an entity had another value. */
  readonly notes: ReadonlyMap<string, readonly number[]>;
}

/**
 * Whether two runs of a feature from `before` came out the same, null if not: the shapes and names of
 * what it made or changed, what each came from, and the variables it set. Not an attribute's value:
 * it's no shape, and is kept from being read instead.
 */
export function sameResult(
  oc: Oc,
  before: ModelContext,
  one: ModelContext,
  other: ModelContext,
  saved: boolean,
): Same | null {
  if (saved && !one.sameRecords(other)) return null;
  if (!sameValue(one.variables(), other.variables())) return null;
  if (!sameValue(one.queryVariables(), other.queryVariables())) return null;
  // A sketch may look the same and face the other way, which a hole at its points goes by.
  const planes = [one, other].map(({ sketches }) =>
    sketches
      .slice(before.sketches.length)
      .flatMap(({ plane }) => [...plane.origin, ...plane.normal, ...plane.x]),
  );
  if (!sameValue(planes[0], planes[1])) return null;
  const operations = [...one.operations].flatMap(([key, { definition }]) =>
    before.operations.has(key) || sameValue(definition, other.operations.get(key)?.definition)
      ? []
      : [key],
  );
  const known = before.geometry.entities;
  /** What a later pick could tell it by: a thing that was there by its id, a new one by its makers. */
  const nameOf = (model: ModelContext, { id, type, bodyType, construction, ...entity }: Entity) =>
    JSON.stringify([
      known.has(id) ? id : null,
      saved ? [entity.order, model.lastModifyingOperation(id, entity.createdBy)] : null,
      [type, bodyType, construction, entity.createdBy, entity.alsoCreatedBy, entity.cap],
      entity.sketch,
      model.geometry.origins.get(id) ?? null,
    ]);
  const changes = (model: ModelContext) => {
    const named = new Map<string, { entity: Entity; numbers: readonly number[] }[]>();
    for (const [id, entity] of model.geometry.entities) {
      if (known.get(id) === entity) continue;
      const name = nameOf(model, entity);
      named.set(name, [...(named.get(name) ?? []), { entity, numbers: measured(oc, entity) }]);
    }
    const gone = [...known.keys()].filter((id) => !model.geometry.entities.has(id));
    return { named, gone: gone.join() };
  };
  const [a, b] = [changes(one), changes(other)];
  if (a.gone !== b.gone || a.named.size !== b.named.size) return null;
  const turned: string[] = [];
  const faces: string[] = [];
  const notes = new Map<string, readonly number[]>();
  const frames = new Map<string, Pick<Frame, "xAxis" | "zAxis">>();
  for (const [name, mine] of a.named) {
    const theirs = [...(b.named.get(name) ?? [])];
    if (theirs.length !== mine.length) return null;
    for (const { entity, numbers } of mine) {
      const at = theirs.findIndex(({ numbers: found }) =>
        numbers.every((n, i) => Math.abs(n - found[i]!) < SAME),
      );
      const [match] = at < 0 ? [] : theirs.splice(at, 1);
      if (!match || !sameNames(entity, match.entity)) return null;
      const differing = entity.attributes.flatMap(({ value }, i) =>
        sameValue(value, match.entity.attributes[i]!.value) ? [] : [i],
      );
      if (differing.length) notes.set(entity.id, differing);
      if (entity.type === "FACE") {
        const [p, q] = [entity, match.entity].map(({ shape }) => somewhereOn(oc, shape));
        if (p!.some((c, i) => Math.abs(c - q![i]!) > SAME)) faces.push(entity.id);
      }
      const [mineAt, theirsAt] = [entity.frame, match.entity.frame];
      if (mineAt && theirsAt) {
        const isMoved = (axis: "xAxis" | "zAxis") =>
          mineAt[axis].some((c, i) => Math.abs(c - theirsAt[axis][i]!) > SAME);
        if (mineAt.origin.some((c, i) => Math.abs(c - theirsAt.origin[i]!) > SAME)) return null;
        if (isMoved("xAxis") || isMoved("zAxis"))
          frames.set(entity.id, { xAxis: theirsAt.xAxis, zAxis: theirsAt.zAxis });
      }
      if (entity.type !== "EDGE" || entity.bodyType !== "WIRE") continue;
      const [p, q] = [entity, match.entity].map(({ shape }) => {
        const walk = new EdgeWalk(oc, shape, isReversed(shape));
        return walk.at(walk.parameter(1 / 4, false)).point;
      });
      if (p!.some((c, i) => Math.abs(c - q![i]!) > SAME)) turned.push(entity.id);
    }
  }
  return { turned, faces, frames, notes, operations };
}

/** Whether two entities have attributes of the same names, and the same properties like a color. */
const sameNames = (one: Entity, other: Entity) =>
  one.attributes.length === other.attributes.length &&
  one.attributes.every(({ name }, i) => name === other.attributes[i]!.name) &&
  one.properties.size === other.properties.size &&
  [...one.properties].every(([key, value]) => sameValue(value, other.properties.get(key)));
