/** Feature JSON as Onshape's feature list holds it, for tests that replay one. */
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
