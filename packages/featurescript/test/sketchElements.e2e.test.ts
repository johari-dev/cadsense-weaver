import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { circle, feature, line, picks, TOP } from "./featureJson.ts";

/**
 * Sketch elements there's no way to draw here. Ways this goes wrong: the sketch is drawn without the
 * element, or reported as failing in Onshape; the message names the element in Onshape's type names
 * instead of words; the stop reads like one other inputs could get past, so an agent tries again and
 * again; or a stop that other inputs do get past reads like one they can't.
 */

type Entity = NonNullable<FeatureJson["entities"]>[number];
const runtime = await FeatureScriptRuntime.withGeometry();
const sketch = (...entities: Entity[]) =>
  feature("Drawn", "newSketch", [picks("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities,
  });
const rebuilt = (...features: FeatureJson[]) => runtime.partStudio().rebuild({ features });

const curve = (type: string, more: Partial<Entity> = {}): Entity => ({
  btType: "BTMSketchCurveSegment-155",
  entityId: "odd",
  isConstruction: false,
  startParam: 0,
  endParam: 1,
  geometry: { btType: type },
  ...more,
});
const other = (btType: string): Entity => ({ btType, entityId: "odd", isConstruction: false });
const plain = circle("ring", [0, 0], 5);

describe("sketch elements that can't be drawn here", () => {
  it.each([
    ["a spline through points", curve("BTCurveGeometryInterpolatedSpline-116")],
    ["a spline", curve("BTCurveGeometrySpline-118")],
    ["a Bézier curve", curve("BTCurveGeometryControlPointSpline-2197")],
    ["a conic", curve("BTCurveGeometryConic-2284")],
    ["part of an ellipse", curve("BTCurveGeometryEllipse-1189")],
    [
      "a circle that runs clockwise",
      { ...plain, geometry: { ...plain.geometry, clockwise: true } },
    ],
    ["text", other("BTMSketchTextEntity-1761")],
    ["an image", other("BTMSketchImageEntity-763")],
  ])("stops for good at a sketch with %s", (words, entity) => {
    const { complete, features } = rebuilt(sketch(plain, entity), {
      ...sketch(plain),
      featureId: "Next",
    });
    expect(complete).toBe(false);
    expect(features).toHaveLength(1);
    expect(features[0]).toMatchObject({ featureId: "Drawn", isFinal: true });
    expect(features[0]!.fault?.message).toContain(
      `A sketch with ${words} can't be built on this computer yet.`,
    );
  });

  it("doesn't call a stop final that other inputs get past", () => {
    const point = other("BTMSketchPoint-158");
    const ellipse = {
      ...plain.geometry,
      btType: "BTCurveGeometryEllipse-1189",
      minorRadius: 0.003,
    };
    const { geometry, ...bare } = { ...plain, entityId: "odd" };
    const { geometry: _, ...segment } = curve("BTCurveGeometryLine-117");
    for (const [missing, why, whole] of [
      [point, /without a position/, { ...point, x: 0, y: 0.01 }],
      [bare, /curve without geometry/, { ...bare, geometry }],
      [segment, /curve without geometry/, line("odd", [10, 0], [20, 0])],
      [
        {
          ...plain,
          entityId: "odd",
          geometry: { ...plain.geometry, btType: "BTCurveGeometryCircl-115" },
        },
        /element of type "BTCurveGeometryCircl-115"/,
        { ...plain, entityId: "odd" },
      ],
      [
        { ...plain, btType: "BTMSketchCurv-4", entityId: "odd", geometry: ellipse },
        /element of type "BTMSketchCurv-4"/,
        { ...plain, entityId: "odd", geometry: ellipse },
      ],
      [other("BTMtoString-158"), /element of type "BTMtoString-158"/, { ...point, x: 0, y: 0.01 }],
      [
        other("BTMSketchPiont-158"),
        /element of type "BTMSketchPiont-158"/,
        { ...point, x: 0, y: 0.01 },
      ],
    ] as const) {
      const [stopped] = rebuilt(sketch(plain, missing)).features;
      expect(stopped!.fault?.message).toMatch(why);
      expect(stopped!.isFinal).toBe(false);
      expect(rebuilt(sketch(plain, whole)).features[0]).toMatchObject({
        status: "OK",
        isFinal: false,
      });
    }
  });
});
