import { describe, expect, it } from "vite-plus/test";

import { formatValue } from "../src/runtime/Value.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, written } from "./featureJson.ts";

/**
 * Sketch curves extruded into surfaces, beyond the ones Onshape answered (answers.e2e.test.ts has
 * those): what follows from them, and what must stop.
 *
 * Ways this goes wrong: a surface faces the other way, so what's thickened lies on its other side; it
 * starts or ends at another height; curves that meet become several surfaces, or ones that don't
 * become one; a picked end is another edge; a way that isn't known passes.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
type Entities = NonNullable<FeatureJson["entities"]>;
const sketch = (id: string, plane: string, entities: Entities) =>
  feature(id, "newSketch", [written("sketchPlane", plane)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const arc = (id: string, at: [number, number], radius: number, start: number, end: number) => ({
  ...circle(id, at, radius),
  btType: "BTMSketchCurveSegment-155",
  startParam: (start * Math.PI) / 180,
  endParam: (end * Math.PI) / 180,
});
const edge = (id: string) => `sketchEntityQuery(makeId("Path"), EntityType.EDGE, "${id}")`;
const surface = (picks: readonly string[], down = false, more: FeatureJson["parameters"] = []) =>
  feature("Wall", "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SURFACE"),
    choice("surfaceOperationType", "NewSurfaceOperationType", "NEW"),
    written("surfaceEntities", ...picks),
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", down),
    amount("depth", "10 mm"),
    ...more,
  ]);
const thicken = feature("Thick", "thicken", [
  choice("operationType", "NewBodyOperationType", "NEW"),
  written("entities", 'qCreatedBy(makeId("Wall"), EntityType.BODY)'),
  flag("midplane", false),
  amount("thickness1", "2 mm"),
  flag("oppositeDirection", false),
  amount("thickness2", "0 mm"),
  flag("keepTools", true),
]);
/** The bodies of a kind, each as low x y z, high x y z in millimeters. */
const boxes = (features: readonly FeatureJson[], bodyType: "SHEET" | "SOLID") => {
  const run = runtime.partStudio().rebuild({ features });
  const stopped = run.features.find(({ status }) => status !== "OK");
  const found = [...(run.geometry?.entities.values() ?? [])].filter(
    (entity) => entity.type === "BODY" && entity.bodyType === bodyType && !entity.sketch,
  );
  return {
    why: stopped?.fault?.message ?? stopped?.statusEnum ?? "",
    boxes: found
      .filter(({ construction }) => !construction)
      .map(({ shape }) => {
        const box = new run.oc!.Bnd_Box();
        run.oc!.BRepBndLib.AddOptimal(shape, box, false, false);
        const at = [box.GetXMin(), box.GetYMin(), box.GetZMin()];
        const to = [box.GetXMax(), box.GetYMax(), box.GetZMax()];
        return [...at, ...to].map((c) => Math.round(c * 1e6) / 1e3 || 0);
      }),
  };
};
const path = (...entities: Entities) => sketch("Path", TOP, entities);
const straight = path(line("a", [0, 0], [30, 0]));

describe("surfaces extruded from curves", () => {
  it("start where the extrude does, and go both ways", () => {
    const both = surface([edge("a")], false, [
      flag("hasSecondDirection", true),
      choice("secondDirectionBound", "BoundingType", "BLIND"),
      flag("secondDirectionOppositeDirection", true),
      amount("secondDirectionDepth", "4 mm"),
    ]);
    expect(boxes([straight, both], "SHEET")).toEqual({ why: "", boxes: [[0, 0, -4, 30, 0, 10]] });
    // Thickened to the line's right, seen against the extrude; so to its left when that's turned.
    expect(boxes([straight, both, thicken], "SOLID").boxes).toEqual([[0, -2, -4, 30, 0, 10]]);
    expect(boxes([straight, surface([edge("a")], true), thicken], "SOLID").boxes).toEqual([
      [0, 0, -10, 30, 2, 0],
    ]);
  });

  it("are one for all curves that meet, facing out of a loop", () => {
    const slot = path(
      line("s", [0, 0], [30, 0]),
      arc("e", [30, 5], 5, 270, 450),
      line("n", [30, 10], [0, 10]),
      arc("w", [0, 5], 5, 90, 270),
      line("x", [0, 30], [10, 30]),
    );
    const made = surface(["s", "e", "n", "w", "x"].map(edge));
    expect(boxes([slot, made], "SHEET")).toEqual({
      why: "",
      boxes: [
        [-5, 0, 0, 35, 10, 10],
        [0, 30, 0, 10, 30, 10],
      ],
    });
    expect(boxes([slot, made, thicken], "SOLID").boxes).toEqual([
      [-7, -2, 0, 37, 12, 10],
      [0, 28, 0, 10, 30, 10],
    ]);
  });

  it("have edges for ends", () => {
    // A second surface stands on what the first one ends with.
    const run = runtime.partStudio().rebuild({ features: [straight, surface([edge("a")])] });
    const module = runtime.load(
      "surfaces/ask.fs",
      `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export const it = function(context is Context)
{
    const z = function(cap) { return evBox3d(context, { "topology" : qCapEntity(makeId("Wall"), cap, EntityType.EDGE), "tight" : true }).maxCorner[2] / millimeter; };
    const count = function(q) { return size(evaluateQuery(context, q)); };
    return [round(z(CapType.START)), round(z(CapType.END)), count(qCapEntity(makeId("Wall"), CapType.EITHER, EntityType.EDGE)), count(qNonCapEntity(makeId("Wall"), EntityType.EDGE)), count(qNonCapEntity(makeId("Wall"), EntityType.FACE))];
};`,
    );
    const it = runtime.interpreter.topLevelValue(module, "it");
    expect(formatValue(runtime.interpreter.callFunction(it, [run.context]))).toBe(
      "[ 0 , 10 , 2 , 2 , 1 ]",
    );
  });

  it("go once they're thickened, by themselves or by all their faces", () => {
    const { parameters, ...rest } = thicken;
    const used = (pick: string) => [
      straight,
      surface([edge("a")]),
      {
        ...rest,
        parameters: parameters.map((one) =>
          one.parameterId === "entities"
            ? written("entities", pick)
            : one.parameterId === "keepTools"
              ? flag("keepTools", false)
              : one,
        ),
      },
    ];
    for (const type of ["BODY", "FACE"]) {
      const features = used(`qCreatedBy(makeId("Wall"), EntityType.${type})`);
      expect(boxes(features, "SHEET")).toEqual({ why: "", boxes: [] });
      expect(boxes(features, "SOLID").boxes).toHaveLength(1);
    }
  });

  it("close up into solids with their ends, or stop where an end doesn't fit", () => {
    const tube = (id: string, x: number, radius: number, cover: number) => [
      sketch(`${id}_path`, TOP, [circle("c", [x, 0], radius)]),
      {
        ...surface([`sketchEntityQuery(makeId("${id}_path"), EntityType.EDGE, "c")`]),
        featureId: id,
        name: id,
      },
      feature(`${id}_top`, "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", TOP),
        amount("offset", "10 mm"),
      ]),
      sketch(`${id}_low`, TOP, [circle("d", [x, 0], cover)]),
      sketch(`${id}_high`, `qCreatedBy(makeId("${id}_top"), EntityType.FACE)`, [
        circle("d", [x, 0], cover),
      ]),
    ];
    const enclosed = (cover: number, x = 40) => [
      ...tube("A", 0, 5, 5),
      ...tube("B", x, 6, cover),
      feature("Solid", "enclose", [
        written(
          "entities",
          ...["A", "B"].flatMap((id) => [
            `qCreatedBy(makeId("${id}"), EntityType.BODY)`,
            `qSketchRegion(makeId("${id}_low"))`,
            `qSketchRegion(makeId("${id}_high"))`,
          ]),
        ),
        flag("keepTools", false),
      ]),
    ];
    expect(boxes(enclosed(6), "SOLID").boxes).toHaveLength(2);
    // Ends that are too wide, and two tubes that run into each other.
    for (const features of [enclosed(10), enclosed(6, 8)]) {
      const stopped = boxes(features, "SHEET");
      expect(stopped.why).toMatch(/not supported locally/);
      expect(stopped.boxes).toHaveLength(2);
    }
  });

  it("don't say which way they're extruded in turn when they're picked at once", () => {
    const two = path(line("a", [0, 0], [30, 0]), line("b", [50, 0], [60, 20]));
    const further = feature("Further", "extrude", [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      written("entities", 'qCreatedBy(makeId("Wall"), EntityType.FACE)'),
      choice("endBound", "BoundingType", "BLIND"),
      amount("depth", "10 mm"),
    ]);
    const made = boxes([two, surface(["a", "b"].map(edge)), further], "SOLID");
    expect(made).toEqual({ why: expect.stringMatching(/face different ways/), boxes: [] });
  });

  it("aren't rounded, but stay where that stops", () => {
    const corner = path(line("a", [0, 0], [30, 0]), line("b", [30, 0], [30, 20]));
    const side = surface(["a", "b"].map(edge));
    const upright = 'qParallelEdges(qCreatedBy(makeId("Wall"), EntityType.EDGE), vector(0, 0, 1))';
    const round = feature("Round", "fillet", [
      written("entities", `qContainsPoint(${upright}, vector(30, 0, 5) * millimeter)`),
      amount("radius", "2 mm"),
      flag("tangentPropagation", true),
    ]);
    const made = boxes([corner, side, round], "SHEET");
    expect(made.why).toMatch(/a surface is not supported/);
    expect(made.boxes).toEqual([[0, 0, 0, 30, 20, 10]]);
  });

  it("stop where Onshape's answer isn't known", () => {
    const stops = (features: readonly FeatureJson[], why: RegExp) => {
      const made = boxes(features, "SHEET");
      expect(made.why).toMatch(why);
      expect(made.boxes).toEqual([]);
    };
    const which = /Which way Onshape has this surface face/;
    // A loop drawn clockwise, and an arc extruded down: a circle's rule and a line's disagree.
    const clockwise = path(
      line("a", [0, 0], [0, 20]),
      line("b", [0, 20], [30, 0]),
      line("c", [30, 0], [0, 0]),
    );
    const loop = ["a", "b", "c"].map(edge);
    stops([clockwise, surface(loop)], which);
    expect(boxes([clockwise, surface(loop, true)], "SHEET").why).toBe("");
    const bow = path(arc("a", [0, 0], 10, 0, 90));
    expect(boxes([bow, surface([edge("a")])], "SHEET").why).toBe("");
    stops([bow, surface([edge("a")], true)], which);
    // An edge of a region, not a curve of the sketch.
    const region = `qFarthestAlong(qAdjacent(qSketchRegion(makeId("Path")), AdjacencyType.EDGE, EntityType.EDGE), vector(0, -1, 0))`;
    stops([clockwise, surface([region])], /a sketch's own curves/);
    // Every curve at once, drawn both ways: which one is first isn't known.
    const mixed = path(line("a", [0, 0], [10, 0]), line("b", [20, 0], [10, 0]));
    const every = 'qBodyType(qCreatedBy(makeId("Path"), EntityType.EDGE), BodyType.WIRE)';
    stops([mixed, surface([every])], which);
    expect(boxes([mixed, surface(["a", "b"].map(edge))], "SHEET").why).toBe("");
    // Two sketches, one seen from below: which way they go hangs on the first.
    const under = [
      feature("Under", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", TOP),
        amount("offset", "0 mm"),
        flag("flipNormal", true),
      ]),
      sketch("Other", 'qCreatedBy(makeId("Under"), EntityType.FACE)', [
        line("u", [0, 50], [30, 50]),
      ]),
    ];
    const anywhere =
      "qBodyType(qSketchFilter(qGeometry(qEverything(EntityType.EDGE), GeometryType.LINE), SketchObject.YES), BodyType.WIRE)";
    stops([straight, ...under, surface([anywhere])], /face different ways/);
    const backward = path(line("a", [10, 0], [20, 0]), line("b", [0, 0], [10, 0]));
    expect(boxes([backward, surface([every])], "SHEET").why).toBe("");
    const onward = path(line("a", [0, 0], [10, 0]), line("b", [10, 0], [20, 0]));
    expect(boxes([onward, surface([every])], "SHEET").why).toBe("");
    const fork = path(
      line("a", [0, 0], [30, 0]),
      line("b", [30, 0], [50, 0]),
      line("c", [30, 0], [30, 20]),
    );
    stops([fork, surface(loop)], /More than two lines of this surface/);
    const loose = path(line("a", [0, 0], [30, 0]), line("b", [30, 0.0001], [30, 20]));
    stops([loose, surface(["a", "b"].map(edge))], /nearly meet/);
    const over = path(
      line("a", [0, 0], [40, 0]),
      line("b", [40, 0], [40, 20]),
      line("c", [40, 20], [20, -20]),
    );
    stops([over, surface(loop)], /run over each other/);
    // Up to something, and along a direction that leans.
    stops(
      [straight, surface([edge("a")], false, [choice("endBound", "BoundingType", "THROUGH_ALL")])],
      /up to something/,
    );
    const leaning = [
      flag("hasExtrudeDirection", true),
      written("extrudeDirection", 'sketchEntityQuery(makeId("Way"), EntityType.EDGE, "w")'),
    ];
    const way = sketch("Way", 'qCreatedBy(makeId("Front"), EntityType.FACE)', [
      line("w", [0, 0], [10, 10]),
    ]);
    stops([straight, way, surface([edge("a")], false, leaning)], /at a slant/);
    const ring = path(circle("c", [0, 0], 10));
    stops([ring, way, surface([edge("c")], false, leaning)], /at a slant/);
  });
});
