import type { OnshapeFeature } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import type * as Schema from "effect/Schema";

import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { drawingOf } from "./sketchDimensions.ts";

type Json = Schema.Json;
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
/** Shorter ones have no direction that is worth holding, and could shrink to nothing. */
const MIN_LENGTH = 1e-7;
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
  const cornerAt = (end: string, [x, y]: readonly [number, number], tolerance: number) => {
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
      Math.abs(Math.sin((Number(entity.endParam) - Number(entity.startParam)) / 2)) < MIN_BEND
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

/**
 * The changed sketch without those constraints of Weaver that it would not add to the new drawing: they would
 * pull it back to how it was. One that somebody else wrote or changed always stays.
 */
export const withoutOutdated = (before: OnshapeFeature, after: OnshapeFeature): OnshapeFeature => {
  if (!Array.isArray(before.constraints) || !Array.isArray(after.constraints)) return after;
  const old = before.constraints;
  const isOurs = (one: Json): one is JsonObject =>
    isObject(one) &&
    typeof one.entityId === "string" &&
    one.entityId.startsWith(BY_WEAVER) &&
    old.some((other: Json) => Equal.equals(one, other));
  if (!after.constraints.some(isOurs)) return after;
  const saying = (kind: Json | undefined, of: ReadonlyArray<Json | undefined>) =>
    JSON.stringify([kind, ...of.filter((one) => one !== undefined)]);
  const stillTrue = new Set(
    obviousConstraints({ ...after, constraints: [] }).map(({ kind, of }) => saying(kind, of)),
  );
  const constraints = after.constraints.filter((one: Json) => {
    if (!isOurs(one)) return true;
    const inputs = inputsOf(one.parameters);
    const of = ["localFirst", "localSecond"].map((id) => inputs.get(id)?.value);
    return stillTrue.has(saying(one.constraintType, of));
  });
  return constraints.length === after.constraints.length ? after : { ...after, constraints };
};
