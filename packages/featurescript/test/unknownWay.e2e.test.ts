import { describe, expect, it } from "vite-plus/test";

import { xyz } from "../src/geometry/occt.ts";
import { functionName, type FeatureJson } from "../src/replay/FeatureList.ts";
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
const bow = {
  ...circle("bow", [0, 100], 10),
  btType: "BTMSketchCurveSegment-155",
  startParam: 0,
  endParam: Math.PI,
};
/** A square block that a quarter turn about the wedge's upright edge brings back to its place. */
const square = [
  sketch("Box_sketch", [
    line("s", [-8, -8], [8, -8]),
    line("e", [8, -8], [8, 8]),
    line("n", [8, 8], [-8, 8]),
    line("w", [-8, 8], [-8, -8]),
  ]),
  extrude("Box"),
];
/** A full turn about the wedge's lower edge. */
const disc = [
  sketch("Disc_sketch", [
    line("a", [0, 0], [20, 0]),
    line("b", [20, 0], [20, 10]),
    line("c", [20, 10], [0, 10]),
    line("d", [0, 10], [0, 0]),
  ]),
  feature("Disc", "revolve", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", "NEW"),
    regionsOf("Disc_sketch"),
    written("axis", at(made("Wedge", "EDGE"), 30, 0, 0)),
    flag("fullRevolve", true),
    flag("defaultScope", false),
  ]),
];
const wall = `qGeometry(${made("Rod", "FACE")}, GeometryType.CYLINDER)`;
const corner = (x: number, y: number) => at(made("Wedge", "VERTEX"), x, y, 6);
const connector = (type: string, pick: string, ...more: FeatureJson["parameters"]) =>
  feature("Mate", "mateConnector", [
    choice("originType", "OriginCreationType", "ON_ENTITY"),
    written("originQuery", pick),
    choice("entityInferenceType", "EntityInferenceType", type),
    flag("requireOwnerPart", false),
    ...more,
  ]);
const mate = made("Mate", "BODY");
const up = [flag("transform", true), amount("translationZ", "10 mm")];
const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});
const list = (parameterId: string, ...items: FeatureJson["parameters"][]) => ({
  btType: "BTMParameterArray-2025",
  parameterId,
  items: items.map((parameters) => ({ parameters })),
});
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
    "a pattern along a connector in its middle": [connector("MID_POINT", edge), row(mate)],
    "a connector up from its middle": [connector("MID_POINT", edge, ...up)],
    "a connector up from a rim": [...rod, connector("CENTER", rim, ...up)],
    "a connector at a rod's top": [...rod, connector("TOP_AXIS_POINT", wall)],
    "a pattern along a copy of a curve made of it": [
      composite,
      sketch("Along", [line("l", [0, 0], [20, 0])]),
      feature("Second", "linearPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", made("Copy", "BODY")),
        written("directionOne", 'sketchEntityQuery(makeId("Along"), EntityType.EDGE, "l")'),
        amount("distance", "80 mm"),
        amount("instanceCount", "2"),
      ]),
      row(made("Second", "EDGE")),
    ],
    "a corner that two edges only have in common one way": [
      connector(
        "POINT",
        `qNthElement(qSubtraction(qUnion([${corner(60, 0)}, ${corner(0, 40)}]), qIntersection([qEdgeVertex(${edge}, true), qEdgeVertex(${at(made("Wedge", "EDGE"), 30, 0, 6)}, false)])), 0)`,
      ),
    ],
    "a corner told by an edge that only one way leads to": [
      connector(
        "POINT",
        `qNthElement(qSubtraction(qUnion([${corner(60, 0)}, ${corner(0, 40)}]), qEdgeVertex(qParallelEdges(qAdjacent(qEdgeVertex(${edge}, true), AdjacencyType.VERTEX, EntityType.EDGE), vector(0, 0, 1)), false)), 0)`,
      ),
    ],
    "a pattern around the rim of a full turn about it": [
      ...disc,
      row(at(made("Disc", "EDGE"), 0, 10, 0)),
    ],
    "a hole down to a connector that leans on it": [
      ...square,
      sketch("Site", [point("location", 2, 1)]),
      connector(
        "MID_POINT",
        at(made("Wedge", "EDGE"), 0, 0, 3),
        flag("transform", true),
        choice("rotationType", "RotationType", "ABOUT_X"),
        amount("rotation", "45 deg"),
      ),
      feature("Bore", "hole", [
        choice("style", "HoleStyle", "SIMPLE"),
        choice("endStyle", "HoleEndStyle", "UP_TO_ENTITY"),
        choice("startStyle", "HoleStartStyle", "SKETCH"),
        flag("oppositeDirection", true),
        amount("holeDiameter", "2 mm"),
        written("locations", 'sketchEntityQuery(makeId("Site"), EntityType.VERTEX, "location")'),
        written("scope", made("Box", "BODY")),
        written("endBoundEntity", mate),
        flag("offset", false),
        choice("tipAngleStyle", "TipAngleStyle", "FLAT"),
        amount("holeDepthComputed", "3 mm"),
      ]),
    ],
    "a surface swept from it": [
      feature("Sheet", "sweep", [
        choice("bodyType", "ExtendedToolBodyType", "SURFACE"),
        choice("surfaceOperationType", "NewSurfaceOperationType", "NEW"),
        written("surfaceProfiles", at(made("Wedge", "EDGE"), 30, 0, 0)),
        written("path", at(made("Wedge", "EDGE"), 0, 0, 3)),
      ]),
    ],
    "a quarter turn that leaves a cylinder as it was, but not its axes": [
      sketch("Pin_sketch", [circle("c", [0, 0], 4)]),
      extrude("Pin"),
      turned("Turn", "Pin", at(made("Wedge", "EDGE"), 0, 0, 3), "90 deg"),
    ],
    "a sketch on a connector, which faces one way or the other": [
      connector("MID_POINT", at(made("Wedge", "EDGE"), 0, 0, 3)),
      { ...sketch("On", [point("p", 0, 0)]), parameters: [written("sketchPlane", mate)] },
    ],
    "a point along a copy of an arc drawn clockwise": [
      sketch("Bow", [
        { ...bow, geometry: { ...bow.geometry, clockwise: true } },
        line("l", [0, 0], [30, 0]),
      ]),
      feature("Second", "linearPattern", [
        choice("patternType", "PatternType", "PART"),
        written("entities", 'qOwnerBody(sketchEntityQuery(makeId("Bow"), EntityType.EDGE, "bow"))'),
        written("directionOne", 'sketchEntityQuery(makeId("Bow"), EntityType.EDGE, "l")'),
        amount("distance", "80 mm"),
        amount("instanceCount", "2"),
      ]),
      {
        ...pointAt("0.25"),
        parameters: [
          choice("pointType", "PointType", "EDGE_POINT"),
          written("entities", made("Second", "EDGE")),
          amount("parameter", "0.25"),
        ],
      },
    ],
    "a remembered corner": [
      feature("Corner", "queryVariable", [
        text("name", "corner"),
        text("description", ""),
        choice("selectionType", "SelectionType", "SELECTION"),
        written("selectionQuery", `qEdgeVertex(${edge}, true)`),
        flag("evaluateOnUse", false),
        flag("showSelection", false),
        flag("addAdditionalQueries", false),
      ]),
    ],
    "a distance that differs by less than a ten-thousandth of a millimeter": [
      sketch("Near", [point("r", 30.00004, 20)]),
      feature("Distance", "assignVariable", [
        choice("mode", "VariableMode", "MEASURED"),
        choice("measurementMode", "VariableMeasurementMode", "DISTANCE"),
        text("name", "d"),
        written(
          "entityCouple",
          `qEdgeVertex(${edge}, true)`,
          'sketchEntityQuery(makeId("Near"), EntityType.VERTEX, "r")',
        ),
      ]),
    ],
    "a quarter turn that only swaps a square's sides": [
      ...square,
      turned("Turn", "Box", at(made("Wedge", "EDGE"), 0, 0, 3), "90 deg"),
    ],
    "a turn about it too small to see": [
      ...square,
      turned("Turn", "Box", at(made("Wedge", "EDGE"), 0, 0, 3), "0.0001 deg"),
    ],
    "a scaled sweep from the middle of it": [
      feature("Middle", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", TOP),
        amount("offset", "3 mm"),
        flag("oppositeDirection", false),
      ]),
      {
        ...sketch("Profile", [circle("c", [0, 0], 1)]),
        parameters: [written("sketchPlane", made("Middle", "FACE"))],
      },
      feature("Sweep", "sweep", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        written("profiles", 'qSketchRegion(makeId("Profile"))'),
        written("path", at(made("Wedge", "EDGE"), 0, 0, 3)),
        flag("extendToFullPath", true),
        flag("hasScale", true),
        amount("scaleFactor", "2"),
      ]),
    ],
    "a lifted end of an arc": [
      sketch("Arc_sketch", [bow, line("chord", [-10, 100], [10, 100])]),
      extrude("Arc"),
      feature("Edit", "editCurve", [
        written("wire", at(made("Arc", "EDGE"), 0, 110, 6)),
        flag("editControlPoints", true),
        choice("editPointMode", "EditPointMode", "XYZ"),
        list("selectedIndices", [amount("indexValue", "0")]),
        list("controlPointEdits", [
          amount("index", "0"),
          written("reference"),
          amount("x", "0 mm"),
          amount("y", "0 mm"),
          amount("z", "10 mm"),
          amount("weight", "1"),
        ]),
      ]),
    ],
    "a helix around a rod": [
      ...rod,
      feature("Helix", "helix", [
        choice("axisType", "AxisType", "SURFACE"),
        written("entities", wall),
        choice("pathType", "PathType", "TURNS"),
        amount("startAngle", "0 deg"),
        amount("revolutions", "1.25"),
        choice("handedness", "Direction", "CW"),
        flag("oppositeDirection", false),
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
    // It's the last one that does, not one on the way there.
    expect(run.features).toHaveLength(wedge.length + features.length);
    // Nothing of it stays.
    const last = features.at(-1)!.featureId;
    expect([...run.geometry!.entities.values()].filter((e) => e.createdBy[0] === last)).toEqual([]);
  });

  // A direction retry forks the context. A shared mutable variable would
  // make the two outcomes appear identical, even for opposite directions.
  it("cannot hide an ambiguous direction in a saved box", () => {
    const namespace = "saved";
    const source = `FeatureScript 3095;
      import(path : "onshape/std/geometry.fs", version : "3095.0");
      export const save = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {} { setVariable(context, "cell", new box(0)); });
      export const write = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {} {
          var n = getVariable(context, "cell");
          n[] = evAxis(context, { "axis" : ${edge} }).direction[0];
        });`;
    const result = runtime.partStudio().rebuild(
      {
        features: [
          ...wedge,
          feature("Save", "save", [], { namespace }),
          feature("Write", "write", [], { namespace }),
        ],
      },
      { customFeatures: [{ namespace, source }], leaveOut: true },
    );
    expect(result.leftOut).toEqual(["Save", "Write"]);
    expect(result.features.at(-2)?.fault?.message).toMatch(/mutable/);
  });

  // A later feature can read a status by id. Even an INFO on a nested
  // feature can carry an arbitrary direction past the one that asked.
  it("rejects direction-dependent status text and rolls it back before the next feature", () => {
    const namespace = "saved";
    for (const suffix of ["", ' + "child"']) {
      const source = `FeatureScript 3095;
        import(path : "onshape/std/geometry.fs", version : "3095.0");
        export const write = defineFeature(function(context is Context, id is Id, definition is map)
          precondition {} {
            const way = evAxis(context, { "axis" : ${edge} }).direction;
            reportFeatureInfo(context, id${suffix}, way[0] > 0 ? "east" : "west");
          });
        export const read = defineFeature(function(context is Context, id is Id, definition is map)
          precondition {} {
            if (getFeatureInfo(context, makeId("Write")${suffix}) != undefined)
              throw "stale status";
          });`;
      const result = runtime.partStudio().rebuild(
        {
          features: [
            ...wedge,
            feature("Write", "write", [], { namespace }),
            feature("Read", "read", [], { namespace }),
          ],
        },
        { customFeatures: [{ namespace, source }], leaveOut: true },
      );
      expect(result.leftOut, suffix).toEqual(["Write"]);
      expect(result.features.at(-2)?.fault?.message).toMatch(/^Which way Onshape takes/);
    }
  });

  // The standard API pops outstanding pattern transforms when their
  // parent ends. Otherwise a later feature can see an arbitrary direction.
  it("closes a saved feature's pattern scope before the following feature", () => {
    const namespace = "saved";
    const source = `FeatureScript 3095;
      import(path : "onshape/std/geometry.fs", version : "3095.0");
      export const write = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {} {
          const way = evAxis(context, { "axis" : ${edge} }).direction;
          setFeaturePatternInstanceData(context, id + "i", { "transform" : {
            "linear" : [[1,0,0],[0,1,0],[0,0,1]], "translation" : [way[0],0,0] } });
          if (getFullPatternTransform(context).translation[0] == 0 * meter)
            throw "missing transform inside parent";
        });
      export const read = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {} {
          if (getFullPatternTransform(context).translation[0] != 0 * meter)
            throw "stale pattern transform";
        });`;
    const result = runtime.partStudio().rebuild(
      {
        features: [
          ...wedge,
          feature("Write", "write", [], { namespace }),
          feature("Read", "read", [], { namespace }),
        ],
      },
      { customFeatures: [{ namespace, source }], leaveOut: true },
    );
    expect(result.leftOut).toEqual([]);
  });

  // Six ways at once, one of which decides together with all others.
  const bySix = (goal: number) => `var count = 0;
        for (var edge in [${[
          [0, 0, 3],
          [0, 40, 3],
          [60, 0, 3],
          [30, 20, 6],
          [30, 0, 0],
          [0, 20, 0],
        ]
          .map(([x, y, z]) => at(made("Wedge", "EDGE"), x!, y!, z!))
          .join(", ")}])
          { const way = evAxis(context, { "axis" : edge }).direction; if (way[0] + 2 * way[1] + 4 * way[2] > 0) count += 1; }
        opPoint(context, id + "Point", { "point" : vector(count == ${goal} ? 1 : 0, 0, 0) * millimeter });`;

  // A saved feature can make a point depend on a combination that sampling
  // misses. Nesting it under an ordinary feature must not change the answer.
  it("checks combinations of edge directions in saved features and subfeatures", () => {
    const namespace = "saved";
    const source = `FeatureScript 3095;
      import(path : "onshape/std/geometry.fs", version : "3095.0");
      export const mark = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {} { ${bySix(0)} });`;
    const studio = runtime.partStudio();
    const mark = feature("Mark", "mark", [], { namespace });
    for (const one of [mark, { ...pointAt("0.5"), subFeatures: [mark] }]) {
      const run = studio.rebuild(
        { features: [...wedge, one] },
        { customFeatures: [{ namespace, source }] },
      );
      expect(run.features.at(-1)?.fault?.message, one.featureId).toMatch(
        /^Which way Onshape takes/,
      );
    }
  });

  it("stops a feature of one's own the same way", () => {
    const { source, features } = runtime.readFeatureList({ features: [...wedge, ...rod] });
    const own = {
      byPlane: `const plane = evPlanarEdge(context, { "edge" : ${rim} });
        opPoint(context, id + "Point", { "point" : plane.origin + plane.normal * 10 * millimeter });`,
      // A plain array and a vector with the same numbers.
      byType: `const start = evVertexPoint(context, { "vertex" : qEdgeVertex(${edge}, true) });
        setVariable(context, "value", start[0] > 30 * millimeter ? vector(1, 2, 3) : [1, 2, 3]);`,
      byEnd: `const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : plane(vector(0, 0, 0) * millimeter, vector(0, 0, 1)) });
        skLineSegment(sketch, "l", { "start" : vector(0, 0) * millimeter, "end" : vector(10, 0) * millimeter });
        skSolve(sketch);
        opEditCurve(context, id + "edit", { "wire" : sketchEntityQuery(id + "sketch" + "wireOp", EntityType.BODY, "l"), "edge" : ${edge} });
        opPoint(context, id + "Point", { "point" : evVertexPoint(context, { "vertex" : sketchEntityQuery(id + "sketch" + "wireOp", EntityType.VERTEX, "l.start") }) });`,
      bySix: bySix(3),
      // What it notes is kept, until something goes by it.
      byNote: `const start = evVertexPoint(context, { "vertex" : qEdgeVertex(${edge}, true) });
        setAttribute(context, { "entities" : ${made("Wedge", "BODY")}, "name" : "side", "attribute" : { "east" : start[0] > 30 * millimeter } });
        if (size(getAttributes(context, { "entities" : ${made("Wedge", "BODY")}, "name" : "side", "attributePattern" : { "east" : true } })) > 0)
          opPoint(context, id + "Point", { "point" : vector(0, 0, 0) * millimeter });`,
      byEdit: `opFitSpline(context, id + "wire", { "points" : [vector(0, 0, 0) * millimeter, vector(10, 0, 0) * millimeter] });
        opEditCurve(context, id + "edit", { "wire" : qCreatedBy(id + "wire", EntityType.BODY), "edge" : ${edge} });
        opPoint(context, id + "Point", { "point" : evEdgeTangentLine(context, { "edge" : qCreatedBy(id + "wire", EntityType.EDGE), "parameter" : 0 }).origin });`,
      byMiddle: `const middle = evEdgeTangentLine(context, { "edge" : ${edge}, "parameter" : 0.5 });
        opPoint(context, id + "Point", { "point" : middle.origin });`,
    };
    const module = runtime.load(
      "ways/own.fs",
      source +
        "\n" +
        Object.entries(own)
          .map(
            ([name, body]) =>
              `export const ${name} = function(context is Context, id is Id) { ${body}\n};`,
          )
          .join("\n"),
    );
    for (const name of Object.keys(own)) {
      const run = runtime.runFeatures([
        ...features.map(({ featureId }) => ({
          module,
          feature: functionName(featureId),
          id: featureId,
        })),
        { module, feature: name, id: "Own" },
      ]);
      const why = run.features.at(-1)!.fault?.message ?? "";
      expect(why, name).toMatch(name === "byMiddle" ? /^$/ : /^Which way Onshape takes/);
    }
  });

  it("keeps a full turn about it, but takes no position on its wall", () => {
    const { source, features } = runtime.readFeatureList({ features: [...wedge, ...disc] });
    const on = (
      point: string,
    ) => `const wall = ${at(`qGeometry(${made("Disc", "FACE")}, GeometryType.CYLINDER)`, 10, 0, 10)};
      const found = ${point};
      opPoint(context, id + "Point", { "point" : found });`;
    const module = runtime.load(
      "ways/wall.fs",
      `${source}
export const position = function(context is Context, id is Id) { ${on('evFaceTangentPlane(context, { "face" : wall, "parameter" : vector(0.25, 0.5) }).origin')} };
export const corner = function(context is Context, id is Id) { ${on('evBox3d(context, { "topology" : wall, "tight" : true }).maxCorner')} };`,
    );
    const steps = features.map(({ featureId }) => ({
      module,
      feature: functionName(featureId),
      id: featureId,
      isStd: true,
    }));
    const [taken, left] = ["position", "corner"].map((feature) =>
      runtime
        .runFeatures([...steps, { module, feature, id: "Own" }])
        .features.map(({ fault, status }) => fault?.message ?? status),
    );
    expect(taken!.at(-1)).toMatch(/^Which way Onshape takes/);
    expect(left).toEqual(left!.map(() => "OK"));
  });

  it("builds what is the same either way", () => {
    for (const same of [
      [pointAt("0.5")],
      [composite],
      [turned("Turn", "Wedge", edge, "180 deg")],
      // With a cone on it.
      [
        sketch("Pin_sketch", [circle("c", [100, 20], 4)]),
        extrude("Pin"),
        feature("Bevel", "chamfer", [
          written("entities", at(made("Pin", "EDGE"), 104, 20, 6)),
          choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
          amount("width", "1 mm"),
        ]),
        turned("Turn", "Pin", edge, "180 deg"),
      ],
      // Where it points is only the way it's drawn, until something goes by it.
      [connector("MID_POINT", edge)],
      [...rod, connector("CENTER", rim)],
      // And half a turn about it is the same either way.
      [connector("MID_POINT", edge), turned("Turn", "Wedge", mate, "180 deg")],
    ])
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
