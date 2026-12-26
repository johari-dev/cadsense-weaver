import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * Thin walls beyond the ones Onshape answered (answers.e2e.test.ts has those): what follows from them,
 * and what must stop.
 *
 * Ways this goes wrong: a thickness goes to the other side; a wall that runs over or into itself, or whose
 * corners don't fit, passes with a wrong shape; lines that only nearly meet are joined; a line picked
 * twice counts twice.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
let counter = 0;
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
  before: readonly FeatureJson[] = [],
) => {
  const run = runtime.partStudio().rebuild({
    features: [
      ...before,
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
    // The same wall from whichever line it starts.
    const steps = [
      line("a", [0, 0], [10, 0]),
      line("b", [10, 0], [10, 10]),
      line("c", [10, 10], [20, 10]),
    ];
    for (const order of ["abc", "cba", "bac", "bca"]) {
      const { why, areas } = wall(steps, [...order].map(edge), both(2, 0));
      expect([why, areas.length, areas[0]?.toFixed(6)], order).toEqual(["", 1, "60.000000"]);
    }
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
    // A line that leaves a loop where it starts.
    stops(
      [...box, line("x", [0, 0], [-20, 0])],
      ["b0", "b1", "b2", "b3", "x"].map(edge),
      both(1, 0),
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
    // Closer than Onshape tells apart, but nearly straight on: their lines meet 40 mm away.
    stops(
      [line("a", [0, 0], [100, 0]), line("b", [100, 0.000008], [200, 0.000028])],
      [edge("a"), edge("b")],
      both(2, 0),
      /nearly run on straight/,
    );
    // Drawn both ways and picked at once, though not simply as all the sketch drew.
    const bothWays = [line("a", [0, 0], [30, 0]), line("b", [30, 20], [30, 0])];
    const lines =
      'qGeometry(qCreatedBy(makeId("Wall_sketch"), EntityType.EDGE), GeometryType.LINE)';
    stops(bothWays, [lines], both(2, 0), /drawn both ways/);
    expect(wall(bothWays, [every], both(2, 0)).why).toBe("");
    expect(wall(bothWays, [lines], both(1, 1)).why).toBe("");
    // Two sketches, one seen from below: the first says which way the wall is extruded.
    const under = [
      feature("Under", "cPlane", [
        choice("cplaneType", "CPlaneType", "OFFSET"),
        written("entities", 'qCreatedBy(makeId("Top"), EntityType.FACE)'),
        amount("offset", "0 mm"),
        flag("flipNormal", true),
      ]),
      feature(
        "Other",
        "newSketch",
        [written("sketchPlane", 'qCreatedBy(makeId("Under"), EntityType.FACE)')],
        { btType: "BTMSketch-151", entities: [line("u", [0, 50], [30, 50])], constraints: [] },
      ),
    ];
    const anywhere =
      "qBodyType(qSketchFilter(qGeometry(qEverything(EntityType.EDGE), GeometryType.LINE), SketchObject.YES), BodyType.WIRE)";
    expect(wall(straight, [anywhere], middle(2), false, under).why).toMatch(/face opposite ways/);
    const named = 'sketchEntityQuery(makeId("Other"), EntityType.EDGE, "u")';
    expect(wall(straight, [edge("a"), named], middle(2), false, under).why).toBe("");
    // Next to nothing from the start, and one that is on its inner side.
    for (const end of [30.000005, 30 + 1e-8])
      stops([arc("a", [0, 0], 100, 30, end)], [edge("a")], both(2, 0), /less than 0.001 mm/);
    stops([arc("a", [0, 0], 100, 0, 6e-9)], [edge("a")], both(2, 0), /less than 0.001 mm/);
    stops([arc("a", [0, 0], 100, 0, 0.001)], [edge("a")], both(0, 99.5), /shorter than its/);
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
    stops(hook, ["a", "b", "c", "d"].map(edge), both(1, 1), /runs over or into itself/);
    // Two walls that touch, and one that goes around another.
    stops(
      [...straight, line("b", [0, 3], [30, 3])],
      [edge("a"), edge("b")],
      both(2, 2),
      /runs over or into itself or another/,
    );
    // The very same place twice, a single corner, and a sliver between a ring and its curve's chord.
    for (const [pair, one, two] of [
      [[line("a", [0, 0], [30, 0]), line("b", [30, -2], [0, -2])], 2, 0],
      [[line("a", [0, 0], [30, 0]), line("b", [30, 2], [60, 2])], 1, 1],
      [[circle("a", [0, 0], 100), line("b", [99.8, 5], [99.8, 5.1])], 0.005, 0.005],
    ] as const)
      stops(pair, [edge("a"), edge("b")], both(one, two), /itself or another/);
    stops(
      [circle("c", [0, 0], 20), circle("d", [0, 0], 10)],
      [edge("c"), edge("d")],
      both(1, 1),
      /another/,
    );
  });

  it("stops at lines in several planes, and at an arc drawn clockwise through three points", () => {
    const made = (body: string) => {
      const module = runtime.load(
        `test/thinWall${counter++}.fs`,
        `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
annotation { "Feature Type Name" : "Test" }
export const test = defineFeature(function(context is Context, id is Id, definition is map)
    precondition {}
    {
        const at = function(x, y, z) { return vector(x, y, z) * millimeter; };
        const drawn = function(name, origin, draw)
            {
                const s = newSketchOnPlane(context, id + name, { "sketchPlane" : plane(origin, vector(0, 0, 1)) });
                draw(s);
                skSolve(s);
                return qCreatedBy(id + name, EntityType.EDGE);
            };
        const wall = function(edges)
            {
                opOffsetWire(context, id + "wall", { "edges" : edges, "normal" : vector(0, 0, 1), "offset1" : 2 * millimeter, "offset2" : 0 * millimeter, "flip" : false, "makeRegions" : true });
            };
        ${body}
    });
`,
      );
      const [only] = runtime.runFeatures([{ module, feature: "test" }]).features;
      return only!.fault?.message ?? only!.statusEnum ?? "";
    };
    const lineAt = (name: string, z: number) =>
      `drawn("${name}", at(0, 0, ${z}), function(s) { skLineSegment(s, "l", { "start" : vector(0, ${z}) * millimeter, "end" : vector(30, ${z}) * millimeter }); })`;
    expect(made(`wall(${lineAt("one", 0)});`)).toBe("");
    expect(made(`wall(qUnion([${lineAt("one", 0)}, ${lineAt("two", 5)}]));`)).toMatch(
      /several planes/,
    );
    // A big circle, tilted by next to nothing: it leaves the plane by 0.005 mm.
    expect(
      made(
        `const s = newSketchOnPlane(context, id + "tilted", { "sketchPlane" : plane(at(0, 0, 0), normalize(vector(0, 0.000001, 1)), vector(1, 0, 0)) });
        skCircle(s, "c", { "center" : vector(0, 0) * millimeter, "radius" : 5000 * millimeter });
        skSolve(s);
        wall(qUnion([${lineAt("one", 0)}, qCreatedBy(id + "tilted", EntityType.EDGE)]));`,
      ),
    ).toMatch(/several planes/);
    const arcBy = (y: number) =>
      `wall(drawn("arc", at(0, 0, 0), function(s) { skArc(s, "a", { "start" : vector(10, 0) * millimeter, "mid" : vector(0, ${y}) * millimeter, "end" : vector(-10, 0) * millimeter }); }));`;
    expect(made(arcBy(10))).toBe("");
    expect(made(arcBy(-10))).toMatch(/clockwise curve/);
  });
});
