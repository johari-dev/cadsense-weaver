import type { CadDraft, OnshapeFeature } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

import type { CadProblem } from "./check.ts";
import { lengthOf } from "./expression.ts";
import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { quantitiesInUse } from "./requiredInputs.ts";

type Json = Schema.Json;
type Point = readonly [x: number, y: number];

const objects = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];

/** Where a sketch draws its points, in meters from the origin, by the names dimensions use. */
const pointsOf = (sketch: OnshapeFeature): ReadonlyMap<string, Point> => {
  const points = new Map<string, Point>();
  const add = (name: string, x: unknown, y: unknown) => {
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x + y))
      points.set(name, [x, y]);
  };
  for (const { entityId, geometry, startParam, endParam, x, y } of objects(sketch.entities)) {
    if (typeof entityId !== "string") continue;
    add(entityId, x, y);
    if (!isObject(geometry)) continue;
    // A field that is missing makes NaN, which `add` leaves out.
    const field = (name: string) => Number(geometry[name] ?? NaN);
    const [centerX, centerY] = [field("xCenter"), field("yCenter")];
    add(`${entityId}.center`, centerX, centerY);
    for (const [end, param] of [
      ["start", startParam],
      ["end", endParam],
    ] as const) {
      if (typeof param !== "number") continue;
      if ("pntX" in geometry) {
        add(
          `${entityId}.${end}`,
          field("pntX") + param * field("dirX"),
          field("pntY") + param * field("dirY"),
        );
      } else {
        const turn = geometry.clockwise === true ? -param : param;
        const [along, across] = [Math.cos(turn), Math.sin(turn)].map(
          (part) => part * field("radius"),
        ) as [number, number];
        add(
          `${entityId}.${end}`,
          centerX + along * field("xDir") - across * field("yDir"),
          centerY + along * field("yDir") + across * field("xDir"),
        );
      }
    }
  }
  return points;
};

const queryOf = (parameter: JsonObject | undefined): string => {
  const queries = objects(parameter?.queries);
  const text = queries[0]?.queryString;
  return queries.length === 1 && typeof text === "string" ? text : "";
};
const planeOf = (sketch: OnshapeFeature) => queryOf(inputsOf(sketch.parameters).get("sketchPlane"));

/** The point a pick outside the sketch names, when it is the origin or a point of a sketch on the same plane. */
const pickedPoint = (
  query: string,
  sketch: OnshapeFeature,
  earlier: ReadonlyArray<OnshapeFeature>,
): Point | undefined => {
  if (/^query\s*=\s*qCreatedBy\(makeId\("Origin"\), EntityType\.VERTEX\);?$/.test(query))
    return [0, 0];
  const id = /makeId\("([^"]+)"\)/.exec(query)?.[1];
  const other = earlier.find(({ featureId }) => featureId === id);
  if (other === undefined || planeOf(other) === "" || planeOf(other) !== planeOf(sketch)) return;
  const points = pointsOf(other);
  const named =
    /^query\s*=\s*sketchEntityQuery\(makeId\("[^"]+"\), EntityType\.VERTEX, "([^"]+)"\);?$/.exec(
      query,
    )?.[1];
  if (named !== undefined) return points.get(named);
  const isOnlyPoint =
    objects(other.entities).length === 1 &&
    points.size === 1 &&
    /^query\s*=\s*(?:qBodyType\()?qCreatedBy\(makeId\("[^"]+"\), EntityType\.VERTEX\)(?:, BodyType\.POINT\))?;?$/.test(
      query,
    );
  return isOnlyPoint ? [...points.values()][0] : undefined;
};

/** Lengths the variables before a feature stand for, in meters. */
const lengthsBefore = (draft: CadDraft, earlier: ReadonlyArray<OnshapeFeature>) => {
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
    const [size] = [...inputs].filter(
      ([id, { expression }]) =>
        typeof expression === "string" && quantitiesInUse(feature)?.has(id) !== false,
    );
    set(inputs.get("name")?.value, size?.[1].expression);
  }
  return lengths;
};

const alignmentOf = (dimension: JsonObject | undefined) =>
  inputsOf(dimension?.parameters).get("alignment")?.value;

const inMillimeters = (meters: number) => `${Number((Math.abs(meters) * 1000).toFixed(3))} mm`;

/**
 * Horizontal and vertical dimensions that would put a point on the opposite side of where it is drawn.
 * Onshape follows the dimension, so the shape ends up mirrored, and still rebuilds without an error.
 *
 * Only an exact mirror image counts. A drawing that is merely out of date, after a variable changed
 * for example, is off by some other amount.
 */
export const backwardsDimensions = (draft: CadDraft): ReadonlyArray<CadProblem> =>
  draft.workingFeatures.flatMap((sketch, index): ReadonlyArray<CadProblem> => {
    if (sketch.featureType !== "newSketch" || sketch.suppressed === true) return [];
    const base = draft.baseFeatures.find(({ featureId }) => featureId === sketch.featureId);
    const earlier = draft.workingFeatures.slice(0, index);
    const own = pointsOf(sketch);
    const lengths = lengthsBefore(draft, earlier);
    return objects(sketch.constraints).flatMap((dimension): ReadonlyArray<CadProblem> => {
      const inputs = inputsOf(dimension.parameters);
      const direction = inputs.get("direction")?.value;
      const alignment = alignmentOf(dimension);
      if (direction !== "HORIZONTAL" && direction !== "VERTICAL") return [];
      if (alignment !== "ALIGNED" && alignment !== "ANTI_ALIGNED") return [];
      const before = objects(base?.constraints).find(
        ({ entityId }) => entityId === dimension.entityId,
      );
      // Turning a dimension around is how to move something to the other side.
      if (before !== undefined && alignmentOf(before) !== alignment) return [];
      const pointAt = (end: "First" | "Second") => {
        const name = inputs.get(`local${end}`)?.value;
        return typeof name === "string"
          ? own.get(name)
          : pickedPoint(queryOf(inputs.get(`external${end}`)), sketch, earlier);
      };
      const [first, second] = [pointAt("First"), pointAt("Second")];
      const expression = inputs.get("length")?.expression;
      const length = typeof expression === "string" ? lengthOf(expression, lengths) : null;
      if (first === undefined || second === undefined || length === null) return [];
      const axis = direction === "HORIZONTAL" ? 0 : 1;
      const drawn = second[axis] - first[axis];
      const wanted = alignment === "ALIGNED" ? length : -length;
      if (Math.abs(drawn) < 1e-6 || Math.abs(drawn + wanted) > Math.abs(wanted) / 100) return [];
      const sideOf = (offset: number) =>
        direction === "HORIZONTAL"
          ? offset > 0
            ? "right of"
            : "left of"
          : offset > 0
            ? "above"
            : "below";
      return [
        {
          featureId: sketch.featureId,
          feature: sketch.name,
          input: `${String(dimension.entityId)}.alignment`,
          problem: `This dimension points the wrong way. Its second point is drawn ${inMillimeters(drawn)} ${sideOf(drawn)} the first, but ${alignment} puts it ${inMillimeters(wanted)} ${sideOf(wanted)} it, and Onshape follows the dimension.`,
          fix: `Set alignment to ${alignment === "ALIGNED" ? "ANTI_ALIGNED" : "ALIGNED"}. If the dimension is right, move the drawn point.`,
        },
      ];
    });
  });
