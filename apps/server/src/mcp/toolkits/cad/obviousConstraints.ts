import type { OnshapeFeature } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

import { isObject } from "./feature.ts";
import { drawingOf } from "./sketchDimensions.ts";

type Json = Schema.Json;
interface Held {
  readonly kind: "COINCIDENT" | "HORIZONTAL" | "VERTICAL";
  /** Two ends of curves, or one line. */
  readonly of: ReadonlyArray<string>;
}

/** Up to here two lengths are one for Onshape (`TOLERANCE.zeroLength`), in meters. */
const SAME = 1e-8;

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

/**
 * What a sketch without constraints already shows: ends of curves that meet, and lines that are exactly
 * horizontal or vertical. It is true as drawn, so nothing has a reason to move, and no part of it follows from
 * the rest: ends are joined in a row, never a ring, and a line only ties points that nothing else ties.
 */
export const obviousConstraints = (sketch: OnshapeFeature): ReadonlyArray<Held> => {
  if (Array.isArray(sketch.constraints) && sketch.constraints.length > 0) return [];
  const { points, curves } = drawingOf(sketch);
  /** Where ends meet. */
  const corners: Array<{
    readonly ends: Array<string>;
    readonly curves: Set<string>;
    readonly x: Array<number>;
    readonly y: Array<number>;
  }> = [];
  const cornerOf = new Map<string, number>();
  const joins: Array<Held> = [];
  const isNear = (values: ReadonlyArray<number>, value: number) =>
    values.every((one) => Math.abs(one - value) <= SAME);
  for (const id of curves.keys())
    for (const end of [`${id}.start`, `${id}.end`]) {
      const [x, y] = points.get(end) ?? [];
      if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y))
        continue;
      // One curve is never joined to itself, or it would shrink to a point.
      const at = corners.findIndex(
        (one) => !one.curves.has(id) && isNear(one.x, x) && isNear(one.y, y),
      );
      const corner = corners[at];
      cornerOf.set(end, corner === undefined ? corners.length : at);
      if (corner === undefined)
        corners.push({ ends: [end], curves: new Set([id]), x: [x], y: [y] });
      else {
        joins.push({ kind: "COINCIDENT", of: [corner.ends.at(-1)!, end] });
        corner.ends.push(end);
        corner.curves.add(id);
        corner.x.push(x);
        corner.y.push(y);
      }
    }

  const heights = makeTies(corners.map(({ y }) => y));
  const widths = makeTies(corners.map(({ x }) => x));
  const level = [...curves].flatMap(([id, curve]): Array<Held> => {
    const [from, to] = [cornerOf.get(`${id}.start`), cornerOf.get(`${id}.end`)];
    if (curve.kind !== "line" || from === undefined || to === undefined) return [];
    const isLevel = Math.abs(curve.end[1] - curve.start[1]) <= SAME;
    const isUpright = Math.abs(curve.end[0] - curve.start[0]) <= SAME;
    // Both at once is a line too short to have a direction.
    if (isLevel === isUpright) return [];
    if (isLevel) return heights.tie(from, to) ? [{ kind: "HORIZONTAL", of: [id] }] : [];
    return widths.tie(from, to) ? [{ kind: "VERTICAL", of: [id] }] : [];
  });
  return [...joins, ...level];
};

const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});

/** The sketch with what it already shows as constraints, or as it is when it has some or shows nothing. */
export const withObviousConstraints = (sketch: OnshapeFeature): OnshapeFeature => {
  const found = obviousConstraints(sketch);
  if (found.length === 0 || !Array.isArray(sketch.entities)) return sketch;
  // Constraints name the ends of a curve by its id. One with names of its own is left alone.
  const hasOwnNames = sketch.entities.some(
    (one: Json) =>
      isObject(one) &&
      ((one.startPointId ?? `${String(one.entityId)}.start`) !== `${String(one.entityId)}.start` ||
        (one.endPointId ?? `${String(one.entityId)}.end`) !== `${String(one.entityId)}.end`),
  );
  if (hasOwnNames) return sketch;
  const taken = new Set(
    sketch.entities.flatMap((one: Json) => (isObject(one) ? [String(one.entityId)] : [])),
  );
  let prefix = "held";
  while ([...taken].some((id) => id.startsWith(prefix))) prefix += "_";
  return {
    ...sketch,
    // An agent often leaves these out.
    entities: sketch.entities.map((one: Json) =>
      isObject(one) && one.btType === "BTMSketchCurveSegment-155"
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
