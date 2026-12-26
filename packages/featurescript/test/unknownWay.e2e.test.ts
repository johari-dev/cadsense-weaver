import { describe, expect, it } from "vite-plus/test";

import { xyz } from "../src/geometry/occt.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";

/**
 * Features that go along or around an edge of a part. Which way Onshape's kernel runs one isn't known.
 *
 * Ways this goes wrong: a feature takes OpenCascade's way in silence, so it's on the wrong side or runs
 * backwards; a curve made of such an edge passes the way on as if it were known; one that is the same
 * either way stops for nothing; trying the other way leaves something behind.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const sketch = (id: string, entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    regionsOf(`${id}_sketch`),
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", "6 mm"),
  ]);
const point = (id: string, x: number, y: number) => ({
  btType: "BTMSketchPoint-158",
  entityId: id,
  isConstruction: false,
  isUserPoint: true,
  parameters: [],
  x: x / 1000,
  y: y / 1000,
});
const made = (id: string, type: string) => `qCreatedBy(makeId("${id}"), EntityType.${type})`;
const at = (query: string, x: number, y: number, z: number) =>
  `qContainsPoint(${query}, vector(${x}, ${y}, ${z}) * millimeter)`;
/** A wedge, whose long top edge runs from (60, 0) to (0, 40), or back. */
const wedge = [
  sketch("Wedge_sketch", [
    line("a", [0, 0], [60, 0]),
    line("b", [60, 0], [0, 40]),
    line("c", [0, 40], [0, 0]),
  ]),
  extrude("Wedge"),
  sketch("Points", [point("a", 30, 50), point("b", 45, 70)]),
];
const edge = at(made("Wedge", "EDGE"), 30, 20, 6);
const drawn = (id: string) => `sketchEntityQuery(makeId("Points"), EntityType.VERTEX, "${id}")`;
const turned = (id: string, part: string, axis: string, angle: string) =>
  feature(id, "transform", [
    written("entities", made(part, "BODY")),
    choice("transformType", "TransformType", "ROTATION"),
    written("transformAxis", axis),
    amount("angle", angle),
    flag("oppositeDirection", false),
    flag("makeCopy", false),
  ]);
/** A rod that was turned over, so that the way of its rims isn't known either. */
const rod = [
  sketch("Rod_sketch", [circle("c", [100, 20], 10)]),
  extrude("Rod"),
  sketch("Hinge", [line("l", [100, 0], [120, 0])]),
  turned("Over", "Rod", 'sketchEntityQuery(makeId("Hinge"), EntityType.EDGE, "l")', "180 deg"),
];
const rim = `qNthElement(qFarthestAlong(qGeometry(${made("Rod", "EDGE")}, GeometryType.CIRCLE), vector(0, 0, 1)), 0)`;

const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  const last = run.features.at(-1)!;
  return { run, why: last.fault?.message ?? last.statusEnum ?? "" };
};
const spline = (id: string, ...more: FeatureJson["parameters"]) =>
  feature(id, "fitSpline", [
    choice("fitType", "FitSplineType", "VERTICES"),
    amount("startMagnitude", "1"),
    amount("endMagnitude", "1"),
    ...more,
  ]);
const row = (along: string) =>
  feature("Row", "linearPattern", [
    choice("patternType", "PatternType", "PART"),
    written("entities", made("Wedge", "BODY")),
    written("directionOne", along),
    amount("distance", "80 mm"),
    amount("instanceCount", "2"),
  ]);
const pointAt = (parameter: string) =>
  feature("Point", "cPoint", [
    choice("pointType", "PointType", "EDGE_POINT"),
    written("entities", edge),
    amount("parameter", parameter),
  ]);
const plane = (type: string, pick: string) =>
  feature("Plane", "cPlane", [
    choice("cplaneType", "CPlaneType", type),
    written("entities", pick),
    amount("offset", "6 mm"),
    flag("oppositeDirection", false),
  ]);
const composite = feature("Copy", "compositeCurve", [written("edges", edge)]);
const copy = made("Copy", "EDGE");

describe("a feature that goes by a part's edge", () => {
  const cases: Readonly<Record<string, readonly FeatureJson[]>> = {
    "a pattern along it": [row(edge)],
    "a plane square to it": [plane("MID_PLANE", edge)],
    "a point a quarter along it": [pointAt("0.25")],
    "a spline that starts its way": [
      spline(
        "Spline",
        written("vertices", drawn("a"), drawn("b")),
        written("startDirection", edge),
      ),
    ],
    "a spline from where it starts": [
      spline("Spline", written("vertices", `qEdgeVertex(${edge}, true)`, drawn("b"))),
    ],
    "a bridging curve that leaves its way": [
      feature("Bridge", "bridgingCurve", [
        written("side1", edge),
        written("side2", drawn("b")),
        choice("match1", "BridgingCurveMatchType", "TANGENCY"),
        choice("match2", "BridgingCurveMatchType", "POSITION"),
        choice("method", "BridgingCurveMethod", "CONTROL_POINTS"),
        flag("side2HasVertex", true),
        flag("side1HasFace", false),
        flag("side2HasFace", false),
        flag("flip1", false),
        amount("side1Magnitude", "1"),
        flag("editEdgePositions", true),
        amount("startEdgeParameter", "0.5"),
        flag("editControlPoints", false),
        flag("side1HasVertex", false),
        flag("flip2", false),
        amount("endEdgeParameter", "0.5"),
        flag("editTangencyAngles", false),
      ]),
    ],
    "copies along it": [
      feature("Copies", "curvePattern", [
        choice("patternType", "PatternType", "PART"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        written("entities", made("Wedge", "BODY")),
        written("edges", edge),
        choice("spacingType", "CurvePatternSpacingType", "DISTANCE"),
        amount("distance", "20 mm"),
        amount("instanceCount", "2"),
        choice("orientationType", "CurvePatternOrientationType", "KEEP_ORIENTATION"),
        flag("skipInstances", false),
        { btType: "BTMParameterArray-2025", parameterId: "skippedInstances", items: [] },
      ]),
    ],
    "a connector in its middle": [
      feature("Mate", "mateConnector", [
        choice("originType", "OriginCreationType", "ON_ENTITY"),
        written("originQuery", edge),
        choice("entityInferenceType", "EntityInferenceType", "MID_POINT"),
        flag("requireOwnerPart", false),
      ]),
    ],
    "a pattern along a curve made of it": [composite, row(copy)],
    "a pattern along a spline made of it": [
      spline("Copy", choice("fitType", "FitSplineType", "EDGES"), written("edges", edge)),
      plane("MID_PLANE", copy),
    ],
    "a plane beside a rim": [...rod, plane("OFFSET", rim)],
    "a helix from a rim": [
      ...rod,
      feature("Helix", "helix", [
        choice("axisType", "AxisType", "CIRCLE"),
        written("edge", rim),
        choice("pathType", "PathType", "TURNS_PITCH"),
        amount("startAngle", "0 deg"),
        amount("revolutions", "2"),
        amount("helicalPitch", "5 mm"),
        choice("handedness", "Direction", "CW"),
        flag("oppositeDirection", false),
      ]),
    ],
    "a quarter turn about it": [turned("Turn", "Wedge", edge, "90 deg")],
  };
  it.each(Object.entries(cases))("stops for %s", (_, features) => {
    const { run, why } = rebuild([...wedge, ...features]);
    expect(why).toBe(
      "Which way Onshape takes an edge or axis this feature goes by isn't known here, and each way gives another result. So its shape can't be shown here; Onshape will build it.",
    );
    expect(run.features.slice(0, -1).filter(({ status }) => status !== "OK")).toEqual([]);
    // Nothing of it stays.
    const last = features.at(-1)!.featureId;
    expect([...run.geometry!.entities.values()].filter((e) => e.createdBy[0] === last)).toEqual([]);
  });

  it("builds what is the same either way", () => {
    for (const same of [[pointAt("0.5")], [composite], [turned("Turn", "Wedge", edge, "180 deg")]])
      expect(rebuild([...wedge, ...same]).why).toBe("");
    // Half a turn about the edge puts the far corner as far on the other side of it.
    const { run } = rebuild([...wedge, turned("Turn", "Wedge", edge, "180 deg")]);
    const corners = [...run.geometry!.entities.values()]
      .filter(({ type, bodyType }) => type === "VERTEX" && bodyType === "SOLID")
      .map(({ shape }) =>
        xyz(run.oc!.BRep_Tool.Pnt(run.oc!.TopoDS.Vertex(shape))).map(
          (c) => Math.round(c * 1e6) / 1e3,
        ),
      );
    const [x, y] = [
      (2 * 60 * 40 * 40) / (60 ** 2 + 40 ** 2),
      (2 * 60 * 40 * 60) / (60 ** 2 + 40 ** 2),
    ];
    expect(
      corners.some(([a, b, c]) => Math.abs(a! - x) < 1e-2 && Math.abs(b! - y) < 1e-2 && c === 6),
    ).toBe(true);
  });
});
