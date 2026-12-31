import type { CadDraft, OnshapeFeature } from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import {
  changeableStudioOf,
  expressionOf,
  uncertainNames,
  VARIABLE_REFERENCE,
} from "@t3tools/shared/cadVariables";
import type * as Schema from "effect/Schema";

import { insertedVariables } from "../../../cad/mirror/variableChanges.ts";
import type { CadProblem } from "./check.ts";
import { lengthOf, quantityOf } from "./expression.ts";
import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { closestNames } from "./requiredInputs.ts";

type Json = Schema.Json;
type Point = readonly [x: number, y: number];
type Features = ReadonlyArray<OnshapeFeature>;
type Curve =
  | { readonly kind: "line"; readonly start: Point; readonly end: Point }
  | { readonly kind: "circle"; readonly center: Point; readonly radius: number };

const objects = (value: Json | undefined): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];
const textOf = (parameter: JsonObject | undefined) =>
  typeof parameter?.value === "string" && parameter.value !== "" ? parameter.value : undefined;

/** What a sketch draws, in meters from its origin, by the names constraints use. */
interface Drawing {
  readonly points: ReadonlyMap<string, Point>;
  readonly curves: ReadonlyMap<string, Curve>;
}

export const drawingOf = (sketch: OnshapeFeature): Drawing => {
  const points = new Map<string, Point>();
  const curves = new Map<string, Curve>();
  for (const { entityId: id, geometry, startParam, endParam, x, y } of objects(sketch.entities)) {
    if (typeof id !== "string") continue;
    if (typeof x === "number" && typeof y === "number") points.set(id, [x, y]);
    if (!isObject(geometry)) continue;
    // Not a number when missing. Nothing agrees with that, so the sketch is left alone.
    const field = (name: string) => {
      const value = geometry[name];
      return typeof value === "number" ? value : NaN;
    };
    const setEnds = (pointAt: (param: number) => Point) => {
      if (typeof startParam !== "number" || typeof endParam !== "number") return null;
      const [start, end] = [pointAt(startParam), pointAt(endParam)];
      points.set(`${id}.start`, start).set(`${id}.end`, end);
      return { start, end };
    };
    if (geometry.btType === "BTCurveGeometryLine-117") {
      const ends = setEnds((param) => [
        field("pntX") + param * field("dirX"),
        field("pntY") + param * field("dirY"),
      ]);
      if (ends !== null) curves.set(id, { kind: "line", ...ends });
    } else if (geometry.btType === "BTCurveGeometryCircle-115") {
      const center: Point = [field("xCenter"), field("yCenter")];
      const radius = field("radius");
      points.set(`${id}.center`, center);
      curves.set(id, { kind: "circle", center, radius });
      setEnds((param) => {
        const turn = geometry.clockwise === true ? -param : param;
        const [along, across] = [Math.cos(turn) * radius, Math.sin(turn) * radius];
        return [
          center[0] + along * field("xDir") - across * field("yDir"),
          center[1] + along * field("yDir") + across * field("xDir"),
        ];
      });
    }
  }
  return { points, curves };
};

const queryOf = (parameter: JsonObject | undefined): string => {
  const queries = objects(parameter?.queries);
  const text = queries[0]?.queryString;
  return queries.length === 1 && typeof text === "string" ? text : "";
};

/** Every function agents and recorded lists pick a sketch's face with. */
const FACE_PICKS = new Set([
  "qCreatedBy",
  "qCapEntity",
  "qParallelPlanes",
  "qFarthestAlong",
  "makeId",
  "vector",
]);

/**
 * The readable pick of the face a sketch is on, or null when its origin may be elsewhere than the
 * part's origin seen straight on: a mate connector, for one, brings an origin of its own.
 */
const faceOf = (sketch: OnshapeFeature, earlier: Features): string | null => {
  const query = queryOf(inputsOf(sketch.parameters).get("sketchPlane"));
  const functions = [...query.matchAll(/(\w+)\s*\(/g)].map(([, name]) => name ?? "");
  const makers = [...query.matchAll(/makeId\(\s*"([^"]*)"\s*\)/g)].map(([, id]) => id ?? "");
  return makers.length > 0 &&
    makers.length === functions.filter((name) => name === "makeId").length &&
    functions.every((name) => FACE_PICKS.has(name)) &&
    query.includes("EntityType.FACE") &&
    makers.every(
      (id) =>
        ["Top", "Front", "Right"].includes(id) ||
        earlier.some(({ featureId, featureType }) => featureId === id && featureType === "extrude"),
    )
    ? query
    : null;
};

const setLength = (
  name: Json | undefined,
  expression: Json | undefined,
  into: Map<string, number>,
) => {
  if (typeof name !== "string") return;
  const length = typeof expression === "string" ? lengthOf(expression, into) : null;
  if (length === null) into.delete(name);
  else into.set(name, length);
};

function assignLength(
  feature: JsonObject,
  lengths: Map<string, number>,
  counts?: Map<string, number>,
) {
  if (feature.featureType !== "assignVariable" || feature.suppressed === true) return;
  const inputs = inputsOf(feature.parameters);
  const name = textOf(inputs.get("name"));
  if (!name) return;
  // A measured distance, for example, is only known to Onshape.
  const typed = (inputs.get("mode")?.value ?? "ASSIGNED") === "ASSIGNED";
  const type = inputs.get("variableType")?.value;
  const expr = inputs.get(type === "NUMBER" ? "numberValue" : "lengthValue")?.expression;
  const result = typed && typeof expr === "string" ? quantityOf(expr, lengths, counts) : null;
  lengths.delete(name);
  counts?.delete(name);
  if (type === "LENGTH" && result?.power === 1) lengths.set(name, result.value);
  if (type === "NUMBER" && result?.power === 0) counts?.set(name, result.value);
}

/** Lengths in meters. When checking a quantity's units, retain the counts in the same scope too. */
export const lengthsBefore = (
  draft: CadDraft,
  earlier: ReadonlyArray<JsonObject>,
  numbers = new Map<string, number>(),
) => {
  const lengths = new Map<string, number>();
  for (const table of draft.variableTables) {
    if (!table.variableStudioReference) continue;
    const elementId = changeableStudioOf(table);
    const studio = draft.variableStudios.find((one) => one.elementId === elementId);
    // Worked out in the whole table, because the part may not have all the rows that one of its own needs.
    const inTable = new Map<string, number>();
    const counts = new Map<string, number>();
    const changed = new Set<string>();
    const uncertain = uncertainNames(draft, table);
    for (const row of studio?.variables ?? table.variables) {
      const { name } = row;
      const change = draft.variableChanges.find(
        (one) => one.elementId === elementId && one.name === name,
      );
      const now = change?.expression ?? expressionOf(row);
      if (
        change ||
        uncertain.has(name) ||
        (now && Array.from(now.matchAll(VARIABLE_REFERENCE)).some(([, ref]) => changed.has(ref!)))
      )
        changed.add(name);
      let result = now && !uncertain.has(name) ? quantityOf(now, inTable, counts) : null;
      // An unsupported function can still supply an input to a later row. Never use
      // its synced answer once any upstream value has changed.
      if (
        !result &&
        row.value &&
        now &&
        !changed.has(name) &&
        /\b(?!(?:sqrt|floor|ceil)\b)\w+\s*\(/.test(now)
      )
        result = quantityOf(row.value, new Map());
      inTable.delete(name);
      counts.delete(name);
      if (result?.power === 1 && row.type === "LENGTH") inTable.set(name, result.value);
      if (result?.power === 0 && row.type === "NUMBER") counts.set(name, result.value);
    }
    for (const { name } of table.variables) {
      const length = inTable.get(name);
      if (length === undefined) lengths.delete(name);
      else lengths.set(name, length);
      const count = counts.get(name);
      if (count === undefined) numbers.delete(name);
      else numbers.set(name, count);
    }
  }
  for (const feature of earlier) assignLength(feature, lengths, numbers);
  return lengths;
};

/** Explain a failed step using only the lengths in scope at that point in the feature list. */
export function missingLength(
  draft: CadDraft,
  name: string,
  lengths: ReadonlyMap<string, number>,
  features: readonly JsonObject[],
  at: number,
) {
  const places = new Map<string, string>();
  for (const table of draft.variableTables) {
    if (!table.variableStudioReference) continue;
    const id = changeableStudioOf(table);
    const studio = draft.variableStudios.find((s) => s.elementId === id);
    for (const row of table.variables)
      places.set(
        row.name,
        studio ? `Variable Studio ${JSON.stringify(studio.name)}` : "a Variable Studio",
      );
  }
  let assignment: string | undefined;
  let elsewhere: string | undefined;
  for (const [i, feature] of features.entries()) {
    const inputs = inputsOf(feature.parameters);
    if (feature.featureType === "assignVariable") {
      const key = textOf(inputs.get("name"));
      if (!key) continue;
      const place = `feature ${String(feature.featureId)}`;
      if (!feature.suppressed && i < at) places.set(key, place);
      else if (key === name && i === at && !feature.suppressed)
        assignment = `#${name} is set by ${place} and has no value before this assignment`;
      else if (key === name)
        elsewhere = `#${name} is set by ${place}, which is ${feature.suppressed ? "suppressed" : "after this step"}`;
    } else if (inputs.has(name)) {
      elsewhere ??= `${name} is an input on feature ${String(feature.featureId)}, not a variable`;
    }
  }
  const place = places.get(name);
  const other = draft.variableStudios.find((s) => s.variables.some((v) => v.name === name));
  const why = place
    ? `#${name} exists in ${place}, but this step cannot calculate a length for it`
    : (assignment ??
      (other
        ? `#${name} is in Variable Studio ${JSON.stringify(other.name)}, not in this part`
        : (elsewhere ?? `there is no length #${name} before this step`)));
  const near = closestNames(name, lengths.keys()).map(
    (key) =>
      `#${key} = ${Number((lengths.get(key)! * 1000).toPrecision(10))} mm (${places.get(key) ?? "this part"})`,
  );
  return near.length ? why + ". Closest available lengths: " + near.join(", ") : why;
}

/** Agents round what they draw. */
const TOLERANCE = 1e-5;
const agree = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;
const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);

interface Backwards {
  readonly dimension: JsonObject;
  readonly direction: "HORIZONTAL" | "VERTICAL";
  readonly alignment: "ALIGNED" | "ANTI_ALIGNED";
  /** From the first point to the second, right or up, in meters. */
  readonly drawn: number;
}

/**
 * The dimensions that ask for the exact mirror image of the drawing, in a sketch where every other
 * constraint holds as drawn. Null when one does not hold or is not known here: then Onshape may
 * move what is drawn, and the drawing says nothing about a side.
 */
const backwardsIn = (
  sketch: OnshapeFeature,
  lengths: ReadonlyMap<string, number>,
  pointElsewhere: (query: string) => Point | undefined,
): ReadonlyArray<Backwards> | null => {
  const { points, curves } = drawingOf(sketch);
  const found: Array<Backwards> = [];

  /** Whether the constraint holds as drawn. A backwards dimension is noted and counts as held. */
  const holds = (constraint: JsonObject): boolean => {
    const inputs = inputsOf(constraint.parameters);
    const names = [textOf(inputs.get("localFirst")), textOf(inputs.get("localSecond"))] as const;
    const pointAt = (end: "First" | "Second") => {
      const name = names[end === "First" ? 0 : 1];
      if (name !== undefined) return points.get(name);
      const query = queryOf(inputs.get(`external${end}`));
      return /^query\s*=\s*qCreatedBy\(makeId\("Origin"\), EntityType\.VERTEX\);?$/.test(query)
        ? ([0, 0] as const)
        : pointElsewhere(query);
    };
    const [first, second] = [pointAt("First"), pointAt("Second")];
    const [curve, other] = names.map((name) => (name === undefined ? undefined : curves.get(name)));
    const isAlone = !["localSecond", "externalFirst", "externalSecond"].some((id) =>
      inputs.has(id),
    );
    const expression = inputs.get("length")?.expression;
    const length = typeof expression === "string" ? lengthOf(expression, lengths) : null;

    switch (constraint.constraintType) {
      case "COINCIDENT": {
        if (first !== undefined && second !== undefined)
          return distance(first, second) <= TOLERANCE;
        const point = first ?? second;
        const on = first === undefined ? curve : other;
        if (point === undefined || on === undefined) return false;
        if (on.kind === "circle") return agree(distance(on.center, point), on.radius);
        const [dx, dy] = [on.end[0] - on.start[0], on.end[1] - on.start[1]];
        const area = dx * (point[1] - on.start[1]) - dy * (point[0] - on.start[0]);
        return agree(area / Math.hypot(dx, dy), 0);
      }
      case "HORIZONTAL":
      case "VERTICAL": {
        const [a, b] =
          isAlone && curve?.kind === "line" ? [curve.start, curve.end] : [first, second];
        const axis = constraint.constraintType === "HORIZONTAL" ? 1 : 0;
        return a !== undefined && b !== undefined && agree(a[axis], b[axis]);
      }
      case "EQUAL":
        return curve?.kind === "circle"
          ? other?.kind === "circle" && agree(curve.radius, other.radius)
          : curve?.kind === "line" &&
              other?.kind === "line" &&
              agree(distance(curve.start, curve.end), distance(other.start, other.end));
      case "LENGTH":
        return (
          isAlone &&
          curve?.kind === "line" &&
          length !== null &&
          agree(distance(curve.start, curve.end), length)
        );
      case "DIAMETER":
      case "RADIUS": {
        const radius = constraint.constraintType === "RADIUS" ? 1 : 2;
        return curve?.kind === "circle" && length !== null && agree(curve.radius * radius, length);
      }
      case "DISTANCE": {
        const direction = inputs.get("direction")?.value;
        const alignment = inputs.get("alignment")?.value;
        if (
          first === undefined ||
          second === undefined ||
          // No recording shows what Onshape makes of a negative size.
          length === null ||
          length < 0 ||
          (direction !== "HORIZONTAL" && direction !== "VERTICAL") ||
          (alignment !== "ALIGNED" && alignment !== "ANTI_ALIGNED")
        )
          return false;
        const axis = direction === "HORIZONTAL" ? 0 : 1;
        const drawn = second[axis] - first[axis];
        const wanted = alignment === "ALIGNED" ? length : -length;
        if (agree(drawn, wanted)) return true;
        found.push({ dimension: constraint, direction, alignment, drawn });
        return agree(-drawn, wanted);
      }
      default:
        return false;
    }
  };
  return objects(sketch.constraints).every(holds) ? found : null;
};

const sizeAndSide = ({ parameters }: JsonObject) => {
  const inputs = inputsOf(parameters);
  return JSON.stringify([
    inputs.get("direction")?.value,
    inputs.get("alignment")?.value,
    inputs.get("length")?.expression,
  ]);
};

const describe = (direction: Backwards["direction"], meters: number) =>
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
 * Horizontal and vertical dimensions new in the `edited` sketches that would put a point on the
 * opposite side of where it is drawn. Onshape follows the dimension, so the shape ends up mirrored,
 * and still rebuilds without an error.
 */
export const backwardsDimensions = (
  draft: CadDraft,
  edited: ReadonlySet<string>,
): ReadonlyArray<CadProblem> => {
  const features = draft.workingFeatures;
  const position = new Map<string, number>(
    features.map(({ featureId }, index) => [featureId, index]),
  );
  /**
   * Also when its sketch was deleted and added again. Onshape saves references in another form and
   * ids may be new, so one with the same size, direction and alignment counts as the same one.
   */
  const isOld = (sketchId: string, dimension: JsonObject) =>
    draft.baseFeatures.some(({ featureId, constraints }) =>
      objects(constraints).some(
        (old) =>
          (featureId === sketchId && old.entityId === dimension.entityId) ||
          sizeAndSide(old) === sizeAndSide(dimension),
      ),
    );
  /** Drawings of earlier sketches where every constraint holds, and null for the others. */
  const trusted = new Map<number, Drawing | null>();
  const trustedAt = (index: number) => {
    const sketch = features[index];
    const known = trusted.get(index);
    if (known !== undefined || sketch === undefined) return known;
    const lengths = lengthsBefore(draft, features.slice(0, index));
    const drawing =
      backwardsIn(sketch, lengths, () => undefined)?.length === 0 ? drawingOf(sketch) : null;
    trusted.set(index, drawing);
    return drawing;
  };

  return features.flatMap((sketch, index): ReadonlyArray<CadProblem> => {
    if (!edited.has(sketch.featureId)) return [];
    if (sketch.featureType !== "newSketch" || sketch.suppressed === true) return [];
    const earlier = features.slice(0, index);
    const face = faceOf(sketch, earlier);
    if (face === null) return [];

    /** A named point of an earlier sketch on the same face, or the only point of one. */
    const pointElsewhere = (query: string): Point | undefined => {
      const [, id, named] =
        /^query\s*=\s*sketchEntityQuery\(makeId\("([^"]+)"\), EntityType\.VERTEX, "([^"]+)"\);?$/.exec(
          query,
        ) ??
        /^query\s*=\s*(?:qBodyType\()?qCreatedBy\(makeId\("([^"]+)"\), EntityType\.VERTEX\)(?:, BodyType\.POINT\))?;?$/.exec(
          query,
        ) ??
        [];
      const at = position.get(id ?? "");
      const other = at === undefined ? undefined : features[at];
      if (at === undefined || at >= index || other?.featureType !== "newSketch") return;
      if (other.suppressed === true || faceOf(other, features.slice(0, at)) !== face) return;
      const points = trustedAt(at)?.points;
      if (named !== undefined) return points?.get(named);
      return points?.size === 1 && objects(other.entities).length === 1
        ? points.values().next().value
        : undefined;
    };

    const found = backwardsIn(sketch, lengthsBefore(draft, earlier), pointElsewhere) ?? [];
    // Onshape solved the old ones, so the drawing is out of date, or one was turned on purpose.
    if (found.some(({ dimension }) => isOld(sketch.featureId, dimension))) return [];
    return found.map(({ dimension, direction, alignment, drawn }) => ({
      featureId: sketch.featureId,
      feature: shownName(sketch),
      input: `${typeof dimension.entityId === "string" ? dimension.entityId : "dimension"}.alignment`,
      problem: `This dimension points the wrong way. Its second point is drawn ${describe(direction, drawn)} the first, but ${alignment} puts it ${describe(direction, -drawn)} it, and Onshape follows the dimension.`,
      fix: `Set alignment to ${alignment === "ALIGNED" ? "ANTI_ALIGNED" : "ALIGNED"}. If the dimension is right, move the drawn point.`,
    }));
  });
};

const projected = (p: JsonObject | undefined) => {
  const qs = objects(p?.queries);
  const ids = qs[0]?.deterministicIds;
  return (
    qs.length === 1 &&
    (qs[0]?.queryString
      ? queryOf(p) === 'query=qCreatedBy(makeId("Origin"), EntityType.VERTEX);'
      : Array.isArray(ids) && ids.length === 1 && ids[0] === "IB")
  );
};

// A pair can contradict the drawing even when unrelated dimensions cannot
// be solved here. Check only explicit distances to the projected origin.
export function pairedDimensions(draft: CadDraft, operations: CadDraft["operations"]) {
  const added = new Set(
    operations.flatMap((op) =>
      op._tag === "add-feature" && op.feature.featureType === "newSketch"
        ? [op.feature.featureId]
        : [],
    ),
  );
  if (!added.size) return [];
  const lengths = new Map<string, number>();
  for (const row of insertedVariables(draft)) {
    setLength(row.name, "formula" in row ? row.formula : row.value, lengths);
  }
  const warnings: string[] = [];
  for (const sketch of draft.workingFeatures) {
    if (sketch.suppressed) continue;
    assignLength(sketch, lengths);
    if (!added.has(sketch.featureId) || sketch.namespace) continue;
    const { points, curves } = drawingOf(sketch);
    const constraints = objects(sketch.constraints);
    const origins = new Set<string>();
    for (const c of constraints) {
      if (c.constraintType !== "COINCIDENT" || c.suppressed) continue;
      const inputs = inputsOf(c.parameters);
      const name = textOf(inputs.get("localFirst"));
      if (
        name &&
        projected(inputs.get("externalSecond")) &&
        points.get(name)?.every((x) => x === 0)
      )
        origins.add(name);
    }
    const pairs = new Map<string, { correct?: string; reversed?: string }>();
    for (const c of constraints) {
      if (c.constraintType !== "DISTANCE" || c.isDriven || c.suppressed) continue;
      const inputs = inputsOf(c.parameters);
      const direction = inputs.get("direction")?.value;
      const expr = inputs.get("length")?.expression;
      if (
        inputs.get("driven")?.value ||
        (direction !== "HORIZONTAL" && direction !== "VERTICAL") ||
        inputs.get("alignment")?.value !== "ALIGNED" ||
        typeof expr !== "string"
      )
        continue;
      const first = textOf(inputs.get("localFirst")),
        second = textOf(inputs.get("localSecond"));
      if ((first && inputs.has("externalFirst")) || (second && inputs.has("externalSecond")))
        continue;
      const fromOrigin = first ? origins.has(first) : projected(inputs.get("externalFirst"));
      const toOrigin = second ? origins.has(second) : projected(inputs.get("externalSecond"));
      if (fromOrigin === toOrigin) continue;
      const name = fromOrigin ? second : first;
      if (!name?.endsWith(".center") || curves.get(name.slice(0, -7))?.kind !== "circle") continue;
      const drawn = points.get(name)?.[direction === "HORIZONTAL" ? 0 : 1];
      const length = lengthOf(expr, lengths);
      if (
        drawn === undefined ||
        length === null ||
        length <= TOLERANCE ||
        !agree(Math.abs(drawn), length)
      )
        continue;
      const key = direction + (fromOrigin ? length : -length);
      const pair = pairs.get(key) ?? {};
      const rightOrAbove = drawn > 0;
      if (rightOrAbove === fromOrigin) pair.correct = name;
      else pair.reversed = name;
      pairs.set(key, pair);
      if (!pair.correct || !pair.reversed) continue;
      const side =
        direction === "HORIZONTAL"
          ? fromOrigin
            ? "on the left"
            : "on the right"
          : fromOrigin
            ? "below"
            : "above";
      const order = fromOrigin
        ? "it first and the origin second"
        : "the origin first and it second";
      warnings.push(
        `In ${shownName(sketch)}, the ${direction.toLowerCase()} dimensions put ${pair.reversed} and ${pair.correct} on the same side of the origin. To keep ${pair.reversed} ${side}, put ${order} in its positive ALIGNED distance.`,
      );
      pairs.delete(key);
    }
  }
  return warnings;
}
