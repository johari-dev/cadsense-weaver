import { FeatureScriptRuntime } from "@t3tools/featurescript";
import { expect, it } from "vite-plus/test";

import { resolveCenters } from "./resolveCenters.ts";

// A transient edge id can change, a pick can disappear or split, or name a face instead.
// Only the unique circle on the actual rebuilt body may supply an assembly connector.
it("resolves a saved edge pick on the final solid after its depth changes", async () => {
  const studio = (await FeatureScriptRuntime.withGeometry()).partStudio();
  const query = (parameterId: string, queryString: string) => ({
    btType: "BTMParameterQueryList-148",
    parameterId,
    queries: [{ btType: "BTMIndividualQuery-138", queryString }],
  });
  const feature = { namespace: "", suppressed: false, name: "Pin" };
  const pin = (depth: string) =>
    studio.rebuild({
      features: [
        {
          ...feature,
          featureId: "profile",
          featureType: "newSketch",
          btType: "BTMSketch-151",
          parameters: [query("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
          constraints: [],
          entities: [
            {
              btType: "BTMSketchCurve-4",
              entityId: "round",
              isConstruction: false,
              geometry: {
                btType: "BTCurveGeometryCircle-115",
                radius: 0.005,
                xCenter: 0,
                yCenter: 0,
                xDir: 1,
                yDir: 0,
              },
            },
          ],
        },
        {
          ...feature,
          featureId: "pin",
          featureType: "extrude",
          btType: "BTMFeature-134",
          parameters: [
            {
              btType: "BTMParameterEnum-145",
              parameterId: "bodyType",
              enumName: "ExtendedToolBodyType",
              value: "SOLID",
            },
            {
              btType: "BTMParameterEnum-145",
              parameterId: "operationType",
              enumName: "NewBodyOperationType",
              value: "NEW",
            },
            query("entities", 'qSketchRegion(makeId("profile"), false)'),
            {
              btType: "BTMParameterEnum-145",
              parameterId: "endBound",
              enumName: "BoundingType",
              value: "BLIND",
            },
            { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: depth },
          ],
        },
      ],
    });
  const base = pin("10 mm");
  const picks = [...base.geometry!.entities.values()].flatMap((edge) => {
    if (edge.type !== "EDGE" || edge.sketch) return [];
    const pick = base.pick(edge.id, { saved: true });
    return "query" in pick ? [pick.query] : [];
  });
  const end = resolveCenters(base, picks).find(({ at }) => at[2] === 0.01);
  expect(end).toBeDefined();
  const next = pin("15 mm");
  const centers = resolveCenters(next, [
    end!.query,
    end!.query,
    'qCreatedBy(makeId("pin"), EntityType.EDGE)',
    'qCreatedBy(makeId("pin"), EntityType.BODY)',
    "bad(",
  ]);
  expect(centers).toMatchObject([{ query: end!.query, at: [0, 0, 0.015] }]);
  expect(next.geometry!.entities.get(centers[0]!.partId)?.type).toBe("BODY");
});
