/** Feature JSON as Onshape's feature list holds it, for tests that replay one. */
import { writeSavedPick, type SavedValue } from "../src/geometry/SavedPick.ts";
import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";

export const choice = (parameterId: string, enumName: string, value: string): ParameterJson => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  enumName,
  value,
});
export const flag = (parameterId: string, value: boolean): ParameterJson => ({
  btType: "BTMParameterBoolean-144",
  parameterId,
  value,
});
export const amount = (parameterId: string, expression: string): ParameterJson => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
/** Picks written as queries, the way an agent writes them. */
export const written = (parameterId: string, ...queries: string[]): ParameterJson => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: queries.map((queryString) => ({
    btType: "BTMIndividualQuery-138",
    queryString: `query=${queryString};`,
  })),
});
/** A region pick that names just its sketch. */
export const regionsOf = (featureId: string, filterInnerLoops?: boolean): ParameterJson => ({
  btType: "BTMParameterQueryList-148",
  parameterId: "entities",
  queries: [
    {
      btType: "BTMIndividualSketchRegionQuery-140",
      featureId,
      ...(filterInnerLoops === undefined ? {} : { filterInnerLoops }),
    },
  ],
});
export const feature = (
  featureId: string,
  featureType: string,
  parameters: readonly ParameterJson[],
  more: Partial<FeatureJson> = {},
): FeatureJson => ({
  btType: "BTMFeature-134",
  featureId,
  featureType,
  name: featureId,
  namespace: "",
  suppressed: false,
  parameters,
  ...more,
});
/** A line between two points and a circle, in millimeters. */
export const line = (id: string, [x1, y1]: [number, number], [x2, y2]: [number, number]) => {
  const length = Math.hypot(x2 - x1, y2 - y1);
  return {
    btType: "BTMSketchCurveSegment-155",
    entityId: id,
    isConstruction: false,
    startParam: 0,
    endParam: length / 1000,
    geometry: {
      btType: "BTCurveGeometryLine-117",
      pntX: x1 / 1000,
      pntY: y1 / 1000,
      dirX: (x2 - x1) / length,
      dirY: (y2 - y1) / length,
    },
  };
};
export const circle = (id: string, [x, y]: [number, number], radius: number) => ({
  btType: "BTMSketchCurve-4",
  entityId: id,
  isConstruction: false,
  geometry: {
    btType: "BTCurveGeometryCircle-115",
    radius: radius / 1000,
    xCenter: x / 1000,
    yCenter: y / 1000,
    xDir: 1,
    yDir: 0,
  },
});

// ------------------------------------------------------------------ writing saved picks

/** A saved pick's value, as Onshape's compressed form holds it. */
export type Saved =
  | string
  | number
  | boolean
  | readonly Saved[]
  | { readonly [key: string]: Saved };
export const hex = (n: number) => n.toString(16);
/** The value as the reader and writer of saved picks hold it. */
function valueOf(value: Saved, key = ""): SavedValue {
  if (key === "entityType") return { kind: "tagged", tag: "EntityType", value: String(value) };
  if (key === "operationId") {
    const parts = String(value).split("/");
    const id: SavedValue = { kind: "parts", parts };
    return { kind: "tagged", tag: "Id", value: { kind: "array", items: [id] } };
  }
  // Of the kinds of query that Onshape writes as an enum, not as a word.
  if (key === "queryType" && ["UNION", "INTERSECTION"].includes(String(value)))
    return { kind: "tagged", tag: "QueryType", value: String(value) };
  if (typeof value !== "object") return value;
  if (Array.isArray(value))
    return { kind: "array", items: value.map((item: Saved) => valueOf(item)) };
  const entries = new Map(Object.entries(value).map(([k, item]) => [k, valueOf(item, k)] as const));
  const map: SavedValue = { kind: "map", entries };
  return "queryType" in value ? { kind: "tagged", tag: "Query", value: map } : map;
}
export const made = (queryType: string, entityType: string, operationId: string, more = {}) => ({
  ...more,
  entityType,
  historyType: "CREATION",
  operationId,
  queryType,
});
export const curve = (sketch: string, id: string) =>
  made("SKETCH_ENTITY", "EDGE", `${sketch}/wireOp`, { sketchEntityId: id });
export const from = (...originals: Saved[]) => ({
  disambiguationData: [{ disambiguationType: "ORIGINAL_DEPENDENCY", originals }],
});
/** The region on the left (1) or right (-1) of a sketch curve. */
export const region = (sketch: string, id: string, side: 1 | -1) =>
  made("IMPRINT", "FACE", `${sketch}/imprint`, {
    disambiguationData: [
      {
        disambiguationType: "TOPOLOGY",
        entities: [
          [made("IMPRINT", "EDGE", `${sketch}/imprint`, { derivedFrom: curve(sketch, id) }), side],
        ],
      },
    ],
  });
export const TOP = made("DUMMY", "FACE", "Top/planeOp");
export const packed = (saved: Saved) => `qCompressed(1.0,"${writeSavedPick(valueOf(saved))}",id)`;

export const picks = (parameterId: string, ...saved: Saved[]): ParameterJson => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: saved.map((pick) => ({
    btType: "BTMIndividualQuery-138",
    queryString: `query=${packed(pick)};`,
  })),
});
