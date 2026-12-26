import type { OnshapeFeature } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import type * as Schema from "effect/Schema";

import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { drawingOf } from "./sketchDimensions.ts";

type Json = Schema.Json;
type Point = readonly [x: number, y: number];
interface Held {
  readonly kind: "COINCIDENT" | "HORIZONTAL" | "VERTICAL";
  /** Two ends of curves, or one line. */
  readonly of: ReadonlyArray<string>;
}

/** Starts the ids of the constraints that Weaver adds. By it they are known as its own later. */
const BY_WEAVER = "heldByWeaver";

/**
 * How far apart numbers may be that are made equal, in meters. For Onshape two points are one up to 1e-8
 * (`TOLERANCE.zeroLength`), and a point may move right and up at once.
 */
const SAME = 1e-8 / Math.SQRT2;
/** The same where an arc ends: its center can move much further than its ends. */
const SAME_ON_ARC = 1e-12;
/** Shorter curves are left alone. Onshape's kernel builds none below 1e-7, and holding one may shorten it. */
const MIN_LENGTH = 1e-6;
/** The sine of half the angle of an arc so flat, or so nearly a whole circle, that its center can be anywhere. */
const MIN_BEND = 1e-3;

/** Where ends of curves meet. */
interface Corner {
  readonly ends: ReadonlyArray<string>;
  readonly x: ReadonlyArray<number>;
  readonly y: ReadonlyArray<number>;
  /** How far apart they may be. */
  readonly same: number;
}

/** Points that are tied to one number already, and how far apart what they were drawn at is. */
const makeTies = (corners: ReadonlyArray<Corner>, axis: "x" | "y") => {
  const groups = corners.map(({ same, [axis]: some }, at) => ({
    members: [at],
    same,
    min: Math.min(...some),
    max: Math.max(...some),
  }));
  return {
    /** Ties two of them. False when they are tied already, or when it would move one that is further off. */
    tie: (a: number, b: number): boolean => {
      const [one, other] = [groups[a]!, groups[b]!];
      const [min, max] = [Math.min(one.min, other.min), Math.max(one.max, other.max)];
      const same = Math.min(one.same, other.same);
      if (one === other || max - min > same) return false;
      const both = { members: [...one.members, ...other.members], same, min, max };
      for (const member of both.members) groups[member] = both;
      return true;
    },
  };
};

const isBare = ({ constraints }: OnshapeFeature) =>
  constraints === undefined || (Array.isArray(constraints) && constraints.length === 0);

/** A line or an arc, the only ones that have ends. */
const isSegment = (entity: JsonObject) => entity.btType === "BTMSketchCurveSegment-155";

/**
 * Whether every name in the sketch stands for one thing, and every end is called after its curve. Otherwise
 * nobody can say here what a constraint would hold.
 */
const hasClearNames = (entities: ReadonlyArray<Json>): boolean => {
  const names = new Set<string>();
  for (const entity of entities) {
    if (!isObject(entity)) return false;
    const { entityId: id, startPointId, endPointId, centerId } = entity;
    if (typeof id !== "string" || id === "") return false;
    const own = [id, `${id}.start`, `${id}.end`, `${id}.center`];
    if (
      isSegment(entity) &&
      [startPointId, endPointId].some((one, at) => (one ?? own[at + 1]) !== own[at + 1])
    )
      return false;
    // Onshape writes an empty one where there is none.
    for (const [at, name] of [startPointId, endPointId, centerId].entries())
      if (typeof name === "string" && name !== "" && name !== own[at + 1]) own.push(name);
    for (const name of own) {
      if (names.has(name) || name.startsWith(BY_WEAVER)) return false;
      names.add(name);
    }
  }
  return true;
};

/** Whether an arc's ends say where its center is. Rounded directions put them off its circle. */
const isFirm = (
  { center, radius }: { readonly center: Point; readonly radius: number },
  ends: ReadonlyArray<Point>,
  angle: number,
) =>
  Math.abs(Math.sin(angle / 2)) >= MIN_BEND &&
  ends.every(
    ([x, y]) => Math.abs(Math.hypot(x - center[0], y - center[1]) - radius) <= SAME_ON_ARC,
  );

/**
 * What a sketch without constraints already shows: ends of curves that meet, and lines that are exactly
 * horizontal or vertical. It is true as drawn, so nothing has a reason to move, and no part of it follows from
 * the rest: ends are joined in a row, never a ring, and a line only ties points that nothing else ties.
 */
export const obviousConstraints = (sketch: OnshapeFeature): ReadonlyArray<Held> => {
  if (!isBare(sketch) || !Array.isArray(sketch.entities) || !hasClearNames(sketch.entities))
    return [];
  const { points, curves } = drawingOf(sketch);
  const corners: Array<Corner> = [];
  const joins: Array<Held> = [];
  const cornerAt = (end: string, [x, y]: Point, tolerance: number) => {
    const at = corners.findIndex((one) => {
      const same = Math.min(one.same, tolerance);
      return (
        one.x.every((other) => Math.abs(other - x) <= same) &&
        one.y.every((other) => Math.abs(other - y) <= same)
      );
    });
    const corner = corners[at];
    if (corner === undefined)
      return corners.push({ ends: [end], x: [x], y: [y], same: tolerance }) - 1;
    joins.push({ kind: "COINCIDENT", of: [corner.ends.at(-1)!, end] });
    corners[at] = {
      ends: [...corner.ends, end],
      x: [...corner.x, x],
      y: [...corner.y, y],
      same: Math.min(corner.same, tolerance),
    };
    return at;
  };
  const lines: Array<{
    readonly kind: "HORIZONTAL" | "VERTICAL";
    readonly id: string;
    readonly from: number;
    readonly to: number;
  }> = [];
  for (const entity of sketch.entities) {
    if (!isObject(entity) || !isSegment(entity)) continue;
    const id = String(entity.entityId);
    const curve = curves.get(id);
    const [start, end] = [points.get(`${id}.start`), points.get(`${id}.end`)];
    if (curve === undefined || start === undefined || end === undefined) continue;
    const [width, height] = [Math.abs(end[0] - start[0]), Math.abs(end[1] - start[1])];
    // Not a number is not longer either.
    if (!(Math.hypot(width, height) >= MIN_LENGTH)) continue;
    const isLine = curve.kind === "line";
    if (
      !isLine &&
      !isFirm(curve, [start, end], Number(entity.endParam) - Number(entity.startParam))
    )
      continue;
    const same = isLine ? SAME : SAME_ON_ARC;
    const from = cornerAt(`${id}.start`, start, same);
    const to = cornerAt(`${id}.end`, end, same);
    if (isLine && (height <= SAME || width <= SAME))
      lines.push({ kind: height <= SAME ? "HORIZONTAL" : "VERTICAL", id, from, to });
  }
  const ties = { HORIZONTAL: makeTies(corners, "y"), VERTICAL: makeTies(corners, "x") };
  return [
    ...joins,
    ...lines.flatMap(({ kind, id, from, to }): ReadonlyArray<Held> =>
      ties[kind].tie(from, to) ? [{ kind, of: [id] }] : [],
    ),
  ];
};

const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});

/** The sketch with what it already shows as constraints, or as it is when it has some or shows nothing. */
export const withObviousConstraints = (sketch: OnshapeFeature): OnshapeFeature => {
  if (sketch.featureType !== "newSketch" || !Array.isArray(sketch.entities)) return sketch;
  const found = obviousConstraints(sketch);
  if (found.length === 0) return sketch;
  const meant = new Set(found.flatMap(({ of }) => of));
  return {
    ...sketch,
    // An agent often leaves these out.
    entities: sketch.entities.map((one: Json) => {
      if (!isObject(one)) return one;
      const id = String(one.entityId);
      const ends = { startPointId: `${id}.start`, endPointId: `${id}.end` };
      return [id, ...Object.values(ends)].some((name) => meant.has(name))
        ? { ...one, ...ends }
        : one;
    }),
    constraints: found.map(({ kind, of: [first = "", second] }, at) => ({
      btType: "BTMSketchConstraint-2",
      entityId: `${BY_WEAVER}${at + 1}`,
      constraintType: kind,
      parameters: [
        text("localFirst", first),
        ...(second === undefined ? [] : [text("localSecond", second)]),
      ],
    })),
  };
};

/** The names whose places right or up these constraints make equal. */
const tiedBy = (held: ReadonlyArray<Held>, direction: "HORIZONTAL" | "VERTICAL") => {
  const groups = new Map<string, ReadonlySet<string>>();
  const groupOf = (name: string) => groups.get(name) ?? new Set([name]);
  for (const { kind, of } of held) {
    if (kind !== "COINCIDENT" && kind !== direction) continue;
    const both = new Set(endsOf(of).flatMap((name) => [...groupOf(name)]));
    for (const name of both) groups.set(name, both);
  }
  return (names: ReadonlyArray<string>) => names.every((name) => groupOf(names[0]!).has(name));
};
/** Two ends, or those of one line. */
const endsOf = (of: ReadonlyArray<string>) =>
  of.length === 1 ? [`${of[0]}.start`, `${of[0]}.end`] : of;

/**
 * The changed sketch without those constraints of Weaver that no longer hold as it is drawn now: they would
 * pull it back to how it was. One that somebody else wrote or changed always stays.
 */
export const withoutOutdated = (before: OnshapeFeature, after: OnshapeFeature): OnshapeFeature => {
  if (!Array.isArray(before.constraints) || !Array.isArray(after.constraints)) return after;
  if (Equal.equals(before.entities, after.entities)) return after;
  const old = before.constraints;
  const isOurs = (one: Json): one is JsonObject =>
    isObject(one) &&
    typeof one.entityId === "string" &&
    one.entityId.startsWith(BY_WEAVER) &&
    old.some((other: Json) => Equal.equals(one, other));
  if (!after.constraints.some(isOurs)) return after;
  const shown = obviousConstraints({ ...after, constraints: [] });
  const { curves } = drawingOf(after);
  const isLevel = tiedBy(shown, "HORIZONTAL");
  const isUpright = tiedBy(shown, "VERTICAL");
  const constraints = after.constraints.filter((one: Json) => {
    if (!isOurs(one)) return true;
    const inputs = inputsOf(one.parameters);
    const of = ["localFirst", "localSecond"].flatMap((id) => {
      const name = inputs.get(id)?.value;
      return typeof name === "string" ? [name] : [];
    });
    const ends = endsOf(of);
    if (one.constraintType === "COINCIDENT") return isLevel(ends) && isUpright(ends);
    // A line may have become an arc, which has no direction although its ends are level.
    if (curves.get(of[0] ?? "")?.kind !== "line") return false;
    return one.constraintType === "HORIZONTAL" ? isLevel(ends) : isUpright(ends);
  });
  return constraints.length === after.constraints.length ? after : { ...after, constraints };
};
