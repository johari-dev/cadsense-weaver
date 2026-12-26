import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * Thin walls beyond the ones Onshape answered (answers.e2e.test.ts has those): what follows from them,
 * and what must stop.
 *
 * Ways this goes wrong: a thickness goes to the other side; a wall that runs over itself, or whose
 * corners don't fit, passes with a wrong shape; lines that only nearly meet are joined; a line picked
 * twice counts twice.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
type Point = [number, number];
const sketch = (entities: NonNullable<FeatureJson["entities"]>) =>
  feature(
    "Wall_sketch",
    "newSketch",
    [written("sketchPlane", 'qCreatedBy(makeId("Top"), EntityType.FACE)')],
    { btType: "BTMSketch-151", entities, constraints: [] },
  );
const arc = (id: string, at: Point, radius: number, start: number, end: number) => ({
  ...circle(id, at, radius),
  btType: "BTMSketchCurveSegment-155",
  startParam: (start * Math.PI) / 180,
  endParam: (end * Math.PI) / 180,
});
const outline = (id: string, corners: readonly Point[]) =>
  corners.map((corner, i) => line(`${id}${i}`, corner, corners[(i + 1) % corners.length]!));
const edge = (id: string) => `sketchEntityQuery(makeId("Wall_sketch"), EntityType.EDGE, "${id}")`;
const region = 'qSketchRegion(makeId("Wall_sketch"))';
const wall = (
  entities: NonNullable<FeatureJson["entities"]>,
  picks: readonly string[],
  thickness: FeatureJson["parameters"],
  down = false,
) => {
  const run = runtime.partStudio().rebuild({
    features: [
      sketch(entities),
      feature("Wall", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "THIN"),
        choice("operationType", "NewBodyOperationType", "NEW"),
        written("wallShape", ...picks),
        ...thickness,
        choice("endBound", "BoundingType", "BLIND"),
        flag("oppositeDirection", down),
        amount("depth", "10 mm"),
      ]),
    ],
  });
  const last = run.features.at(-1)!;
  const box = run.oc && new run.oc.Bnd_Box();
  for (const { type, bodyType, shape } of run.geometry?.entities.values() ?? [])
    if (type === "BODY" && bodyType === "SOLID")
      run.oc!.BRepBndLib.AddOptimal(shape, box!, false, false);
  const at = (value: number) => Math.round(value * 1e6) / 1e3 || 0;
  return {
    why: last.fault?.message ?? last.statusEnum ?? "",
    areas: solidVolumes(run).map((volume) => volume / 10),
    y: box && !box.IsVoid() ? [at(box.GetYMin()), at(box.GetYMax())] : [],
  };
};
const both = (one: number, two: number, flipped = false) => [
  flag("midplane", false),
  amount("thickness1", `${one} mm`),
  flag("flipWall", flipped),
  amount("thickness2", `${two} mm`),
];
const middle = (thickness: number) => [
  flag("midplane", true),
  amount("thickness", `${thickness} mm`),
];

describe("thin walls", () => {
  const straight = [line("a", [0, 0], [30, 0])];
  const angle = [line("a", [0, 0], [30, 0]), line("b", [30, 0], [30, 20])];

  it("goes to the side the first line says, or to both", () => {
    // To the right of the way it's drawn, whichever way it's extruded.
    expect(wall(straight, [edge("a")], both(2, 0))).toEqual({ why: "", areas: [60], y: [-2, 0] });
    expect(wall(straight, [edge("a")], both(2, 0), true).y).toEqual([-2, 0]);
    expect(wall(straight, [edge("a")], both(2, 1)).y).toEqual([-2, 1]);
    expect(wall(straight, [edge("a")], both(2, 1, true)).y).toEqual([-1, 2]);
    expect(wall([line("a", [30, 0], [0, 0])], [edge("a")], both(2, 0)).y).toEqual([0, 2]);
    expect(wall(straight, [edge("a")], middle(4))).toEqual({ why: "", areas: [120], y: [-2, 2] });
    // An outer corner runs on to a point: 32 x 2 and 20 x 2.
    expect(wall(angle, [edge("a"), edge("b")], both(2, 0)).areas[0]).toBeCloseTo(104, 6);
    expect(wall(angle, [edge("a"), edge("b")], both(0, 2)).areas[0]).toBeCloseTo(96, 6);
  });

  it("goes around closed outlines, and makes a wall of each", () => {
    // Drawn clockwise, which doesn't matter for a loop: the first thickness goes outward.
    const box = outline("b", [
      [0, 0],
      [0, 20],
      [30, 20],
      [30, 0],
    ]);
    const around = wall(box, [region], both(2, 0));
    expect(around.why).toBe("");
    expect(around.areas[0]).toBeCloseTo(34 * 24 - 30 * 20, 6);
    expect(around.y).toEqual([-2, 22]);
    // A slot of two arcs that run smoothly into its lines, and a line beside it.
    const slot = [
      line("s", [0, 0], [30, 0]),
      arc("e", [30, 5], 5, 270, 450),
      line("n", [30, 10], [0, 10]),
      arc("w", [0, 5], 5, 90, 270),
      line("x", [0, 30], [10, 30]),
    ];
    const two = wall(slot, ["s", "e", "n", "w", "x"].map(edge), both(1, 1));
    expect(two.why).toBe("");
    expect(two.areas.toSorted((a, b) => a - b)[0]).toBeCloseTo(20, 6);
    expect(two.areas.toSorted((a, b) => a - b)[1]).toBeCloseTo(2 * 60 + Math.PI * (36 - 16), 6);
  });

  it("stops where Onshape's answer isn't known", () => {
    const stops = (
      entities: NonNullable<FeatureJson["entities"]>,
      picks: readonly string[],
      thickness: FeatureJson["parameters"],
      why: RegExp,
    ) => {
      const made = wall(entities, picks, thickness);
      expect(made.why).toMatch(why);
      expect(made.areas).toEqual([]);
    };
    const box = outline("b", [
      [0, 0],
      [30, 0],
      [30, 20],
      [0, 20],
    ]);
    // The sketch's lines, and again the edges of its region.
    const every = 'qCreatedBy(makeId("Wall_sketch"), EntityType.EDGE)';
    stops(box, [every], both(2, 0), /pick each line once/);
    stops(
      [...angle, line("c", [30, 0], [50, 0])],
      ["a", "b", "c"].map(edge),
      both(2, 0),
      /More than two/,
    );
    stops(
      [line("a", [0, 0], [30, 0]), line("b", [30, 0.0001], [30, 20])],
      [edge("a"), edge("b")],
      both(2, 0),
      /nearly meet/,
    );
    // A single edge of the region: which way it runs isn't known, which only one side minds.
    const side = `qFarthestAlong(qAdjacent(${region}, AdjacencyType.EDGE, EntityType.EDGE), vector(0, -1, 0))`;
    stops(box, [side], both(2, 0), /Pick a line drawn/);
    expect(wall(box, [side], middle(2)).why).toBe("");
    // An arc that meets a line at a corner.
    const bent = [line("a", [0, 0], [30, 0]), arc("e", [30, 5], 5, 0, 90)];
    stops(
      [line("a", [0, 0], [35, 5]), bent[1]!],
      [edge("a"), edge("e")],
      both(2, 0),
      /carries on an arc/,
    );
    // Too thick for a short side, for an arc, and for its own shape.
    const step = [
      line("a", [0, 0], [30, 0]),
      line("b", [30, 0], [30, 3]),
      line("c", [30, 3], [60, 3]),
    ];
    expect(wall(step, ["a", "b", "c"].map(edge), both(2, 0)).why).toBe("");
    const nook = [
      line("a", [0, 0], [30, 0]),
      line("b", [30, 0], [30, 3]),
      line("c", [30, 3], [0, 3]),
    ];
    stops(nook, ["a", "b", "c"].map(edge), both(0, 2), /shorter than its corners/);
    stops([circle("c", [0, 0], 5)], [region], both(0, 6), /shorter than its corners/);
    const hook = [
      line("a", [0, 0], [40, 0]),
      line("b", [40, 0], [40, 20]),
      line("c", [40, 20], [20, 20]),
      line("d", [20, 20], [20, 1]),
    ];
    stops(hook, ["a", "b", "c", "d"].map(edge), both(1, 1), /runs over itself/);
    // Two walls that touch, and one that goes around another.
    stops(
      [...straight, line("b", [0, 3], [30, 3])],
      [edge("a"), edge("b")],
      both(2, 2),
      /runs over itself or another/,
    );
    stops(
      [circle("c", [0, 0], 20), circle("d", [0, 0], 10)],
      [edge("c"), edge("d")],
      both(1, 1),
      /another/,
    );
  });
});
