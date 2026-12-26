import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  line,
  picks,
  region,
  regionsOf,
  TOP,
  written,
} from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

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
/** Part of an ellipse of 20 by 10 mm, by angles in degrees; the whole of it without. */
const oval = (more = {}, angles?: readonly [number, number], whole = false): Entity => {
  const { geometry, ...rest } = circle("oval", [0, 0], 20);
  const [startParam, endParam] = (angles ?? [0, 0]).map((angle) => (angle * Math.PI) / 180);
  return {
    ...rest,
    ...(!whole && { btType: "BTMSketchCurveSegment-155" }),
    ...(angles && { startParam, endParam }),
    geometry: {
      ...geometry,
      btType: "BTCurveGeometryEllipse-1189",
      minorRadius: 0.01,
      ...more,
    },
  };
};

describe("sketch elements that can't be drawn here", () => {
  it.each([
    ["a conic", curve("BTCurveGeometryConic-2284")],
    [
      "part of an ellipse that runs clockwise",
      { ...oval({ clockwise: true }), startParam: 0, endParam: 1 },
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
      [
        { ...line("odd", [10, 0], [20, 0]), btType: "BTCurveGeometryConic-2284" },
        /element of type "BTCurveGeometryConic-2284"/,
        line("odd", [10, 0], [20, 0]),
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

/**
 * Ways these go wrong: an ellipse's part is the rest of it, or runs from its short axis, or in turns
 * instead of radians; its ends swap; a circle drawn clockwise is taken for one that isn't by a feature
 * that turns about it, or by a pick of the side it has on its left; or it stops where that's all one.
 */
describe("parts of an ellipse, and clockwise circles", () => {
  const extruded = (entities: ParameterJson) =>
    feature("Raised", "extrude", [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      entities,
      choice("endBound", "BoundingType", "BLIND"),
      amount("depth", "1 mm"),
    ]);
  const raised = (entities: Entity[], constraints: FeatureJson["constraints"] = []) =>
    rebuilt({ ...sketch(...entities), constraints }, extruded(regionsOf("Drawn")));
  const why = ({ features }: ReturnType<typeof rebuilt>) => features.at(-1)!.fault?.message ?? "";
  /** Between part of an ellipse and its chord, a b (t - sin t) / 2 for a stretch of t radians. */
  const cut = ([from, to]: readonly [number, number]) => {
    const turn = ((to - from) * Math.PI) / 180;
    return 100 * (turn - Math.sin(turn));
  };
  const at = (angle: number): [number, number] => {
    const t = (angle * Math.PI) / 180;
    return [20 * Math.cos(t), 10 * Math.sin(t)];
  };

  it.each([
    [30, 200],
    [-60, 45],
    [200, 390],
  ] as const)("draws an ellipse from %i to %i degrees", (...angles) => {
    const chord = line("chord", at(angles[1]), at(angles[0]));
    const joins = (first: string, second: string) => ({
      entityId: `${first}${second}`,
      constraintType: "COINCIDENT",
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "localFirst", value: first },
        { btType: "BTMParameterString-149", parameterId: "localSecond", value: second },
      ],
    });
    // Its start and end have those names, as the ties say.
    const ties = [joins("oval.end", "chord.start"), joins("oval.start", "chord.end")];
    const built = raised([oval({}, angles), chord], ties);
    expect(built.complete, why(built)).toBe(true);
    expect(solidVolumes(built)).toEqual([expect.closeTo(cut(angles), 4)]);
    // The same with its long axis second, a quarter turn on.
    const second = oval({ xDir: 0, yDir: -1, radius: 0.01, minorRadius: 0.02 }, [
      angles[0] + 90,
      angles[1] + 90,
    ]);
    expect(solidVolumes(raised([second, chord]))).toEqual([expect.closeTo(cut(angles), 4)]);
    // And turned by 90 degrees.
    const [x, y] = [at(angles[0]), at(angles[1])].map(([p, q]): [number, number] => [-q, p]) as [
      [number, number],
      [number, number],
    ];
    const upright = raised([oval({ xDir: 0, yDir: 1 }, angles), line("chord", y, x)]);
    expect(solidVolumes(upright)).toEqual([expect.closeTo(cut(angles), 4)]);
  });

  it("asks for its angles where they're missing", () => {
    const built = raised([oval({}), line("chord", [20, 0], [-20, 0])]);
    expect(why(built)).toMatch(/without a startParam and endParam/);
    expect(built.features.at(-1)!.isFinal).toBe(false);
    for (const angles of [
      [0, 0],
      [0, 1e-8],
      [360 - 1e-8, 0],
      [720, 720 + 1e-5],
    ] as const)
      expect(why(raised([oval({}, angles)])), angles.join()).toMatch(/ends where it starts/);
    const vast = oval({ radius: 20, minorRadius: 19 }, [0, 4e-8]);
    expect(why(raised([vast]))).toMatch(/ends where it starts/);
    // All the way round is all of it, but for a rounding error too.
    for (const angles of [
      [0, 360],
      [90, 450 + 1e-9],
      [90, 450 - 1e-9],
    ] as const)
      expect(solidVolumes(raised([oval({}, angles)])), angles.join()).toEqual([
        expect.closeTo(200 * Math.PI, 5),
      ]);
  });

  it("draws a circle and an ellipse that run clockwise, unless it matters which way", () => {
    const ring = { ...plain, geometry: { ...plain.geometry, clockwise: true } };
    const built = raised([ring]);
    expect(built.complete, why(built)).toBe(true);
    expect(solidVolumes(built)).toEqual([expect.closeTo(25 * Math.PI, 6)]);
    expect(solidVolumes(raised([oval({ clockwise: true }, undefined, true)]))).toEqual([
      expect.closeTo(200 * Math.PI, 6),
    ]);
    // Copies about it, a quarter turn one way or the other; half a turn is the same.
    const about = (angle: string) =>
      rebuilt(
        sketch(ring, circle("off", [20, 5], 2)),
        extruded(
          written(
            "entities",
            'qContainsPoint(qSketchRegion(makeId("Drawn")), vector(20, 5, 0) * millimeter)',
          ),
        ),
        feature("Copies", "circularPattern", [
          choice("patternType", "PatternType", "PART"),
          written("entities", 'qCreatedBy(makeId("Raised"), EntityType.BODY)'),
          written("axis", 'sketchEntityQuery(makeId("Drawn"), EntityType.EDGE, "ring")'),
          amount("angle", angle),
          amount("instanceCount", "2"),
          flag("equalSpace", false),
        ]),
      );
    expect(why(about("90 deg"))).toMatch(/Which way Onshape takes/);
    const half = about("180 deg");
    expect(half.complete, why(half)).toBe(true);
    // The side it has on its left.
    const beside = rebuilt(sketch(ring), extruded(picks("entities", region("Drawn", "ring", 1))));
    expect(why(beside)).toMatch(/beside a clockwise curve is not supported/);
    const byOval = extruded(picks("entities", region("Drawn", "oval", 1)));
    const turned = rebuilt(sketch(oval({ clockwise: true }, undefined, true)), byOval);
    expect(why(turned)).toMatch(/beside a clockwise curve is not supported/);
    expect(solidVolumes(rebuilt(sketch(oval({}, undefined, true)), byOval))).toHaveLength(1);
  });
});
