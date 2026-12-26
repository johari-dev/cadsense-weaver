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

/**
 * How far apart numbers may be that are made equal, in meters. For Onshape two points are one up to 1e-8
 * (`TOLERANCE.zeroLength`), and a point may move right and up at once.
 */
const SAME = 1e-8 / Math.SQRT2;

/** Points that are tied to one number already, and how far apart what they were drawn at is. */
const makeTies = (values: ReadonlyArray<ReadonlyArray<number>>) => {
  const groups = values.map((some, at) => ({
    members: [at],
    min: Math.min(...some),
    max: Math.max(...some),
  }));
  return {
    /** Ties two of them. False when they are tied already, or when it would move one that is further off. */
    tie: (a: number, b: number): boolean => {
      const [one, other] = [groups[a]!, groups[b]!];
      const [min, max] = [Math.min(one.min, other.min), Math.max(one.max, other.max)];
      if (one === other || max - min > SAME) return false;
      const both = { members: [...one.members, ...other.members], min, max };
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
 * Every name in the sketch that a constraint could mean, or null when one stands for two things, something
 * has none, or an end is not called after its curve. Then nobody can say here what a constraint would hold.
 */
const namesIn = ({ entities }: OnshapeFeature): ReadonlySet<string> | null => {
  if (!Array.isArray(entities)) return null;
  const names = new Set<string>();
  for (const entity of entities) {
    if (!isObject(entity)) return null;
    const { entityId: id, startPointId, endPointId, centerId } = entity;
    if (typeof id !== "string" || id === "") return null;
    const ends = [`${id}.start`, `${id}.end`];
    if (
      isSegment(entity) &&
      [startPointId, endPointId].some((one, at) => (one ?? ends[at]) !== ends[at])
    )
      return null;
    const own = new Set([id, ...ends, `${id}.center`]);
    // Onshape writes an empty one where there is none.
    for (const name of [startPointId, endPointId, centerId])
      if (typeof name === "string" && name !== "") own.add(name);
    for (const name of own) {
      if (names.has(name)) return null;
      names.add(name);
    }
  }
  return names;
};

/**
 * What a sketch without constraints already shows: ends of curves that meet, and lines that are exactly
 * horizontal or vertical. It is true as drawn, so nothing has a reason to move, and no part of it follows from
 * the rest: ends are joined in a row, never a ring, and a line only ties points that nothing else ties.
 */
export const obviousConstraints = (sketch: OnshapeFeature): ReadonlyArray<Held> => {
  if (!isBare(sketch) || !Array.isArray(sketch.entities) || namesIn(sketch) === null) return [];
  const { points, curves } = drawingOf(sketch);
  /** Where ends meet. */
  const corners: Array<{
    readonly ends: Array<string>;
    readonly x: Array<number>;
    readonly y: Array<number>;
  }> = [];
  const joins: Array<Held> = [];
  const isNear = (values: ReadonlyArray<number>, value: number) =>
    values.every((one) => Math.abs(one - value) <= SAME);
  const cornerAt = (end: string, x: number, y: number) => {
    const at = corners.findIndex((one) => isNear(one.x, x) && isNear(one.y, y));
    const corner = corners[at];
    if (corner === undefined) return corners.push({ ends: [end], x: [x], y: [y] }) - 1;
    joins.push({ kind: "COINCIDENT", of: [corner.ends.at(-1)!, end] });
    corner.ends.push(end);
    corner.x.push(x);
    corner.y.push(y);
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
    const [start, end] = [points.get(`${id}.start`), points.get(`${id}.end`)];
    if (start === undefined || end === undefined || ![...start, ...end].every(Number.isFinite))
      continue;
    const isUpright = Math.abs(end[0] - start[0]) <= SAME;
    const isLevel = Math.abs(end[1] - start[1]) <= SAME;
    // A whole circle, or a line too short to have a direction. Joined, it would shrink to a point.
    if (isUpright && isLevel) continue;
    const from = cornerAt(`${id}.start`, ...start);
    const to = cornerAt(`${id}.end`, ...end);
    if (curves.get(id)?.kind === "line" && (isUpright || isLevel))
      lines.push({ kind: isLevel ? "HORIZONTAL" : "VERTICAL", id, from, to });
  }
  const ties = {
    HORIZONTAL: makeTies(corners.map(({ y }) => y)),
    VERTICAL: makeTies(corners.map(({ x }) => x)),
  };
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
  if (sketch.featureType !== "newSketch") return sketch;
  const found = obviousConstraints(sketch);
  const names = namesIn(sketch);
  if (found.length === 0 || names === null || !Array.isArray(sketch.entities)) return sketch;
  let prefix = "held";
  while ([...names].some((name) => name.startsWith(prefix))) prefix += "_";
  return {
    ...sketch,
    // An agent often leaves these out.
    entities: sketch.entities.map((one: Json) =>
      isObject(one) && isSegment(one)
        ? {
            ...one,
            startPointId: `${String(one.entityId)}.start`,
            endPointId: `${String(one.entityId)}.end`,
          }
        : one,
    ),
    constraints: found.map(({ kind, of: [first = "", second] }, at) => ({
      btType: "BTMSketchConstraint-2",
      entityId: `${prefix}${at + 1}`,
      constraintType: kind,
      parameters: [
        text("localFirst", first),
        ...(second === undefined ? [] : [text("localSecond", second)]),
      ],
    })),
  };
};

const constraintsOf = ({ constraints }: OnshapeFeature): ReadonlyArray<Json> =>
  Array.isArray(constraints) ? constraints : [];

/** What a constraint says, without what Onshape adds to it. */
const saying = (constraint: Json) => {
  if (!isObject(constraint)) return null;
  const inputs = inputsOf(constraint.parameters);
  return JSON.stringify([
    constraint.entityId,
    constraint.constraintType,
    inputs.get("localFirst")?.value,
    inputs.get("localSecond")?.value,
  ]);
};

/**
 * The changed sketch without the constraints that Weaver took from its drawing, when it is drawn differently
 * now: they would pull it back to how it was. Otherwise `after` itself.
 */
export const withoutOutdated = (before: OnshapeFeature, after: OnshapeFeature): OnshapeFeature => {
  if (after.featureType !== "newSketch" || Equal.equals(before.entities, after.entities))
    return after;
  const taken = new Set(
    constraintsOf(withObviousConstraints({ ...before, constraints: [] })).map(saying),
  );
  const constraints = constraintsOf(after);
  const left = constraints.filter((one) => !taken.has(saying(one)));
  return left.length === constraints.length ? after : { ...after, constraints: left };
};
