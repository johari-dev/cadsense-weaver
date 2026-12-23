import type { CadDraft, OnshapeFeature } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

import type { CadProblem } from "./check.ts";
import { lengthOf } from "./expression.ts";
import { inputsOf, isObject, type JsonObject } from "./feature.ts";

type Json = Schema.Json;
type Point = readonly [x: number, y: number];
type Features = ReadonlyArray<OnshapeFeature>;

const objects = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];

/** Where a sketch draws its points, in meters from its origin, by the names dimensions use. */
const pointsOf = (sketch: OnshapeFeature): ReadonlyMap<string, Point> => {
  const points = new Map<string, Point>();
  const add = (name: string, x: Json | undefined, y: Json | undefined) => {
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x + y))
      points.set(name, [x, y]);
  };
  for (const { entityId, geometry, startParam, endParam, x, y } of objects(sketch.entities)) {
    if (typeof entityId !== "string") continue;
    add(entityId, x, y);
    if (!isObject(geometry)) continue;
    // Not a number when missing, and `add` leaves those points out.
    const field = (name: string) => {
      const value = geometry[name];
      return typeof value === "number" ? value : NaN;
    };
    const isLine = geometry.btType === "BTCurveGeometryLine-117";
    if (!isLine && geometry.btType !== "BTCurveGeometryCircle-115") continue;
    const [centerX, centerY] = [field("xCenter"), field("yCenter")];
    if (!isLine) add(`${entityId}.center`, centerX, centerY);
    for (const [end, param] of [
      ["start", startParam],
      ["end", endParam],
    ] as const) {
      if (typeof param !== "number") continue;
      const turn = geometry.clockwise === true ? -param : param;
      const along = Math.cos(turn) * field("radius");
      const across = Math.sin(turn) * field("radius");
      if (isLine)
        add(
          `${entityId}.${end}`,
          field("pntX") + param * field("dirX"),
          field("pntY") + param * field("dirY"),
        );
      else
        add(
          `${entityId}.${end}`,
          centerX + along * field("xDir") - across * field("yDir"),
          centerY + along * field("yDir") + across * field("xDir"),
        );
    }
  }
  return points;
};

const queryOf = (parameter: JsonObject | undefined): string => {
  const queries = objects(parameter?.queries);
  const text = queries[0]?.queryString;
  return queries.length === 1 && typeof text === "string" ? text : "";
};

/**
 * The readable pick of the face a sketch is on, or null. On a face, a sketch's origin is the part's
 * origin seen straight on. A mate connector brings an origin of its own.
 */
const faceOf = (sketch: OnshapeFeature, earlier: Features): string | null => {
  const query = queryOf(inputsOf(sketch.parameters).get("sketchPlane"));
  const onConnector = earlier.some(
    ({ featureId, featureType }) => featureType === "mateConnector" && query.includes(featureId),
  );
  return query.includes("EntityType.FACE") && !onConnector ? query : null;
};

/** Lengths the variables before a feature stand for, in meters. */
const lengthsBefore = (draft: CadDraft, earlier: Features) => {
  const lengths = new Map<string, number>();
  const set = (name: Json | undefined, expression: Json | undefined) => {
    if (typeof name !== "string") return;
    const length = typeof expression === "string" ? lengthOf(expression, lengths) : null;
    if (length === null) lengths.delete(name);
    else lengths.set(name, length);
  };
  for (const table of draft.variableTables)
    if (table.variableStudioReference)
      for (const { name, expression } of table.variables) set(name, expression);
  for (const feature of earlier) {
    if (feature.featureType !== "assignVariable" || feature.suppressed === true) continue;
    const inputs = inputsOf(feature.parameters);
    // Onshape works out the other kinds, a measured distance for example.
    const isTyped = (inputs.get("mode")?.value ?? "ASSIGNED") === "ASSIGNED";
    const isLength = inputs.get("variableType")?.value === "LENGTH";
    set(
      inputs.get("name")?.value,
      isTyped && isLength ? inputs.get("lengthValue")?.expression : undefined,
    );
  }
  return lengths;
};

const isOrigin = (query: string) =>
  /^query\s*=\s*qCreatedBy\(makeId\("Origin"\), EntityType\.VERTEX\);?$/.test(query);

interface Offset {
  readonly dimension: JsonObject;
  readonly direction: "HORIZONTAL" | "VERTICAL";
  readonly alignment: "ALIGNED" | "ANTI_ALIGNED";
  /** From the first point to the second, right or up, in meters. */
  readonly drawn: number;
  readonly wanted: number;
}

const agree = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) / 100);

/**
 * The sketch's horizontal and vertical dimensions, as drawn and as asked for. Null when something in
 * it cannot be worked out: then the drawing may be out of date, and it says nothing about a side.
 */
const offsetsOf = (
  sketch: OnshapeFeature,
  earlier: Features,
  draft: CadDraft,
  pointElsewhere: (query: string) => Point | undefined,
): ReadonlyArray<Offset> | null => {
  if (faceOf(sketch, earlier) === null) return null;
  const points = pointsOf(sketch);
  const lengths = lengthsBefore(draft, earlier);
  const offsets: Array<Offset> = [];
  for (const dimension of objects(sketch.constraints)) {
    const inputs = inputsOf(dimension.parameters);
    const picked = [...inputs.values()].filter((input) => Array.isArray(input.queries));
    const pickedAt = (query: string): Point | undefined =>
      isOrigin(query) ? [0, 0] : pointElsewhere(query);
    if (picked.some((input) => pickedAt(queryOf(input)) === undefined)) return null;
    const type = dimension.constraintType;
    // Neither moves a point.
    if (type === "DIAMETER" || type === "RADIUS") continue;
    if (inputs.has("angle")) return null;
    const size = inputs.get("length");
    if (size === undefined) continue;
    const length = typeof size.expression === "string" ? lengthOf(size.expression, lengths) : null;
    if (length === null) return null;

    const pointAt = (end: "First" | "Second") => {
      const name = inputs.get(`local${end}`)?.value;
      return typeof name === "string"
        ? points.get(name)
        : pickedAt(queryOf(inputs.get(`external${end}`)));
    };
    if (type === "LENGTH") {
      const line = String(inputs.get("localFirst")?.value);
      const [start, end] = [points.get(`${line}.start`), points.get(`${line}.end`)];
      if (start === undefined || end === undefined) return null;
      if (!agree(Math.hypot(end[0] - start[0], end[1] - start[1]), length)) return null;
      continue;
    }
    const direction = inputs.get("direction")?.value;
    const alignment = inputs.get("alignment")?.value;
    const [first, second] = [pointAt("First"), pointAt("Second")];
    if (
      type !== "DISTANCE" ||
      first === undefined ||
      second === undefined ||
      (direction !== "HORIZONTAL" && direction !== "VERTICAL") ||
      (alignment !== "ALIGNED" && alignment !== "ANTI_ALIGNED")
    )
      return null;
    const axis = direction === "HORIZONTAL" ? 0 : 1;
    const drawn = second[axis] - first[axis];
    const wanted = alignment === "ALIGNED" ? length : -length;
    if (!agree(drawn, wanted) && !agree(-drawn, wanted)) return null;
    offsets.push({ dimension, direction, alignment, drawn, wanted });
  }
  return offsets;
};

/** A named point of an earlier sketch on the same face, or the only point of one, if it is where it is drawn. */
const pointIn = (
  query: string,
  sketch: OnshapeFeature,
  earlier: Features,
  draft: CadDraft,
): Point | undefined => {
  const [, id, named] =
    /^query\s*=\s*sketchEntityQuery\(makeId\("([^"]+)"\), EntityType\.VERTEX, "([^"]+)"\);?$/.exec(
      query,
    ) ??
    /^query\s*=\s*(?:qBodyType\()?qCreatedBy\(makeId\("([^"]+)"\), EntityType\.VERTEX\)(?:, BodyType\.POINT\))?;?$/.exec(
      query,
    ) ??
    [];
  const index = earlier.findIndex(({ featureId }) => featureId === id);
  const other = earlier[index];
  if (other?.featureType !== "newSketch" || other.suppressed === true) return;
  const before = earlier.slice(0, index);
  if (faceOf(other, before) !== faceOf(sketch, earlier)) return;
  const offsets = offsetsOf(other, before, draft, () => undefined);
  if (offsets === null || offsets.some(({ drawn, wanted }) => !agree(drawn, wanted))) return;
  const points = pointsOf(other);
  if (named !== undefined) return points.get(named);
  return points.size === 1 && objects(other.entities).length === 1
    ? points.values().next().value
    : undefined;
};

const describe = (direction: Offset["direction"], meters: number) =>
  `${Number((Math.abs(meters) * 1000).toFixed(3))} mm ${
    direction === "HORIZONTAL"
      ? meters > 0
        ? "right of"
        : "left of"
      : meters > 0
        ? "above"
        : "below"
  }`;

/**
 * Horizontal and vertical dimensions that would put a point on the opposite side of where it is drawn.
 * Onshape follows the dimension, so the shape ends up mirrored, and still rebuilds without an error.
 *
 * Reports only an exact mirror image, in a sketch where everything else agrees with the drawing.
 */
export const backwardsDimensions = (draft: CadDraft): ReadonlyArray<CadProblem> =>
  draft.workingFeatures.flatMap((sketch, index): ReadonlyArray<CadProblem> => {
    if (sketch.featureType !== "newSketch" || sketch.suppressed === true) return [];
    const earlier = draft.workingFeatures.slice(0, index);
    const base = draft.baseFeatures.find(({ featureId }) => featureId === sketch.featureId);
    const offsets = offsetsOf(sketch, earlier, draft, (query) =>
      pointIn(query, sketch, earlier, draft),
    );
    return (offsets ?? []).flatMap(({ dimension, direction, alignment, drawn, wanted }) => {
      const before = objects(base?.constraints).find(
        ({ entityId }) => entityId === dimension.entityId,
      );
      // Turning a dimension around is how to move something to the other side.
      const isTurned =
        before !== undefined && inputsOf(before.parameters).get("alignment")?.value !== alignment;
      return isTurned || agree(drawn, wanted)
        ? []
        : [
            {
              featureId: sketch.featureId,
              feature: sketch.name,
              input: `${String(dimension.entityId)}.alignment`,
              problem: `This dimension points the wrong way. Its second point is drawn ${describe(direction, drawn)} the first, but ${alignment} puts it ${describe(direction, wanted)} it, and Onshape follows the dimension.`,
              fix: `Set alignment to ${alignment === "ALIGNED" ? "ANTI_ALIGNED" : "ALIGNED"}. If the dimension is right, move the drawn point.`,
            },
          ];
    });
  });
