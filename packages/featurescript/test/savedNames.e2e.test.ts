import { describe, expect, it } from "vite-plus/test";

import type { FeatureJson, ParameterJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  from,
  line,
  made,
  packed,
  picks,
  regionsOf,
  type Saved,
  TOP,
  written,
} from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * Forms a part drawn in Onshape has its picks and sizes in. Ways this goes wrong: a shortened name finds
 * another part, or one with other edges than it says; a list of six that is whole is taken for a
 * shortened one; of several picks saved as one only the first counts; `PI` is read as a unit or runs
 * into what's beside it; or a form that isn't known is read as one that is.
 */

type Spot = [number, number];
const runtime = await FeatureScriptRuntime.withGeometry();
const rebuilt = (...features: FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  return { run, why: run.features.at(-1)!.fault?.message ?? "" };
};
const volumes = (...features: FeatureJson[]) => {
  const { run, why } = rebuilt(...features);
  expect(run.complete, why).toBe(true);
  return solidVolumes(run).toSorted((a, b) => a - b);
};

/** A stair up from (x, 0): two curves for each step, then down its back and along the floor. */
const stair = (name: string, x: number, steps: number) => {
  const corners: Spot[] = [[x, 0]];
  for (let i = 0; i < steps; i++)
    corners.push([x + 10 * i, 10 * (i + 1)], [x + 10 * (i + 1), 10 * (i + 1)]);
  corners.push([x + 10 * steps, 0]);
  return corners.map((corner, i) =>
    line(`${name}${i}`, corner, corners[(i + 1) % corners.length]!),
  );
};
/** 1 + 2 + ... + n squares of 10 mm. */
const stairArea = (steps: number) => 50 * steps * (steps + 1);
const sketch = (id: string, ...entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [picks("sketchPlane", TOP)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, of: string, depth: string, scope?: ParameterJson) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", scope ? "REMOVE" : "NEW"),
    regionsOf(of),
    choice("endBound", "BoundingType", "BLIND"),
    amount("depth", depth),
    ...(scope ? [flag("defaultScope", false), scope] : []),
  ]);
const curve = (name: string) =>
  made("SKETCH_ENTITY", "EDGE", "Stairs/wireOp", { sketchEntityId: name });
const bodyOf = (...names: string[]) =>
  made("SWEPT_BODY", "BODY", "Up/opExtrude", from(...names.map(curve)));

// Two stairs of 8 edges each, 300 mm2, and one of 6, 100 mm2 and 50 more. A hole through all of them.
const stairs = [
  sketch("Stairs", ...stair("a", 0, 3), ...stair("b", 40, 3), ...stair("c", 80, 2)),
  extrude("Up", "Stairs", "1 mm"),
];
// Another hole in each, so that a volume tells which one was cut.
const [HOLE_A, HOLE_B, HOLE_C] = [4 * Math.PI, 9 * Math.PI, 6.25 * Math.PI];
const cut = (...scope: Saved[]) => [
  ...stairs,
  sketch("Holes", circle("h", [25, 5], 2), circle("i", [65, 5], 3), circle("j", [95, 5], 2.5)),
  extrude("Cut", "Holes", "1 mm", picks("booleanScope", ...scope)),
];
const LONG = stairArea(3);
const SHORT = stairArea(2);
const near = (...sizes: number[]) =>
  sizes.toSorted((a, b) => a - b).map((v) => expect.closeTo(v, 6));

describe("parts named by their edges", () => {
  // An absent pick can become valid, another sketch can reuse the same curve
  // names, and editing the first sketch can remove just one of two bodies.
  it("resolves repeated picks in the history and sketch they were asked in", () => {
    const studio = runtime.partStudio();
    const part = (both: boolean) =>
      studio.rebuild({
        features: [
          sketch("Other", ...stair("a", 100, 3)),
          sketch("Stairs", ...stair("a", 0, 3), ...(both ? stair("b", 40, 3) : [])),
          extrude("Up", "Stairs", "1 mm"),
        ],
      });
    const a = packed(bodyOf("a0", "a1", "a2", "a5", "a6", "a7"));
    const b = packed(bodyOf("b0", "b1", "b2", "b5", "b6", "b7"));
    const two = part(true);
    expect(two.complete).toBe(true);
    expect(two.find(2, a)).toBeNull();
    const first = two.find(3, a);
    const second = two.find(3, b);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first).not.toEqual(second);
    const one = part(false);
    expect(one.complete).toBe(true);
    expect(one.find(3, a)).toHaveLength(1);
    expect(one.find(3, b)).toBeNull();
    expect(two.find(3, b)).toEqual(second);
    expect(two.find(3, a)).toEqual(first);
  });

  it("finds a part of many edges by its first three and its last three", () => {
    const [cutA, cutB, cutC] = [
      near(SHORT, LONG, LONG - HOLE_A),
      near(SHORT, LONG, LONG - HOLE_B),
      near(SHORT - HOLE_C, LONG, LONG),
    ];
    expect(volumes(...cut(bodyOf("a0", "a1", "a2", "a5", "a6", "a7")))).toEqual(cutA);
    // In any order, and also by all of them, as an earlier Onshape saved it.
    expect(volumes(...cut(bodyOf("b7", "b1", "b0", "b5", "b2", "b6")))).toEqual(cutB);
    const all = stair("a", 0, 3).map(({ entityId }) => entityId);
    expect(volumes(...cut(bodyOf(...all)))).toEqual(cutA);
    // Six edges are all that this one has.
    expect(volumes(...cut(bodyOf("c0", "c1", "c2", "c3", "c4", "c5")))).toEqual(cutC);
  });

  // A disc with a chain of five circles across it. What's above and below has the same six curves, but for
  // what's drawn between the others: then the name of the one is the shortened name of the other.
  const chain = [-20, -10, 0, 10, 20].map((x, i) => circle(`s${i}`, [x, 0], 6));
  const chainWith = (...between: NonNullable<FeatureJson["entities"]>) => [
    ...chain.slice(0, 2),
    ...between,
    ...chain.slice(2),
  ];
  const holeAbove = circle("hole", [0, 14], 2);
  const region = (x: number, y: number, of = "Stairs") =>
    `qContainsPoint(qSketchRegion(makeId("${of}")), vector(${x}, ${y}, 0) * millimeter)`;
  const raised = (...regions: string[]) =>
    feature("Up", "extrude", [
      choice("bodyType", "ExtendedToolBodyType", "SOLID"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      written("entities", ...regions),
      choice("endBound", "BoundingType", "BLIND"),
      amount("depth", "1 mm"),
    ]);
  const [below, above] = [region(-5, -12), region(5, 12)];
  const lower = bodyOf("disc", "s0", "s1", "s2", "s3", "s4");
  const drill = (scope: Saved) => [
    sketch("Holes", circle("h", [-5, -14], 2), circle("i", [8, 14], 2)),
    extrude("Cut", "Holes", "1 mm", picks("booleanScope", scope)),
  ];
  const gone = /fits nothing in the local model/;

  const flower = [
    circle("hub", [0, 0], 20),
    circle("east", [18, 0], 5),
    circle("north", [0, 18], 5),
    circle("west", [-18, 0], 5),
    circle("south", [0, -18], 5),
  ];

  // One circle contributes several separate arcs. Counting distinct curves before
  // shortening loses its name. A partial selection, an extra solid or the wrong
  // last curves must not turn that short name into permission to cut.
  it("doesn't transfer an exact four-curve pick to a different selection of regions", () => {
    const drawn = sketch("Stairs", ...flower);
    const short = bodyOf("hub", "north", "west", "south");
    const holes = [
      sketch("Holes", circle("a", [0, 0], 1), circle("b", [0, 21.5], 1)),
      extrude("Cut", "Holes", "1 mm", picks("booleanScope", short)),
    ];
    const separate = raised(region(0, 0), region(18, 0), region(0, 22));
    const [small, large] = volumes(drawn, separate);
    expect(volumes(drawn, separate, ...holes)).toEqual(near(small!, large! - Math.PI));
    const whole = extrude("Up", "Stairs", "1 mm");
    expect(rebuilt(drawn, whole, ...holes).why).toMatch(gone);
    const studio = runtime.partStudio();
    const original = studio.rebuild(
      { features: [drawn, separate, ...holes] },
      { arcNames: "sync" },
    );
    expect(original.complete).toBe(true);
    expect(
      studio.rebuild({ features: [drawn, whole, ...holes] }, { arcNames: original.arcNames })
        .complete,
    ).toBe(false);
  });

  it("counts separate arcs of a circle before shortening a whole sketch body's name", () => {
    const drawn = sketch("Stairs", ...flower);
    const up = extrude("Up", "Stairs", "1 mm");
    const short = bodyOf("hub", "north", "west", "south");
    const [whole] = volumes(drawn, up);
    const studio = runtime.partStudio();
    const list = { features: [drawn, up, ...drill(short)] };
    const original = studio.rebuild(list, { arcNames: "sync" });
    expect(original.complete).toBe(true);
    expect(solidVolumes(original)).toEqual(near(whole! - 8 * Math.PI));
    expect(original.find(3, packed(short))).toHaveLength(1);
    expect(studio.rebuild(list).complete).toBe(false);
    expect(studio.rebuild(list, { arcNames: original.arcNames }).complete).toBe(true);
    const changed = sketch("Stairs", ...flower, circle("extra", [13, 13], 3));
    expect(
      studio.rebuild({ features: [changed, up, ...drill(short)] }, { arcNames: original.arcNames })
        .complete,
    ).toBe(false);
    // The east circle moves clear and the remaining outline now has exactly
    // the four named curves. It is no longer the body recorded at sync.
    const apart = sketch("Stairs", flower[0]!, circle("east", [40, 0], 5), ...flower.slice(2));
    const split = { features: [apart, up, ...drill(short)] };
    const skipped = studio.rebuild(split, { arcNames: original.arcNames, leaveOut: true });
    expect(skipped.leftOut).toEqual(["Cut"]);
    // Comparing the skipped cut must reject the same pick that stopped it.
    expect(skipped.find(3, packed(short))).toBeNull();
    const exact = studio.rebuild(split);
    expect(exact.complete).toBe(true);
    expect(exact.find(3, packed(short))).toHaveLength(1);
    const wrong = bodyOf("hub", "east", "west", "south");
    const atSync = (...features: FeatureJson[]) =>
      studio.rebuild({ features }, { arcNames: "sync" }).features.at(-1)?.fault?.message;
    expect(atSync(drawn, up, ...drill(wrong))).toMatch(gone);
    expect(atSync(drawn, raised(region(0, 0)), ...drill(short))).toMatch(gone);
    const two = sketch("Stairs", ...flower, circle("other", [40, 0], 3));
    expect(atSync(two, up, ...drill(short))).toMatch(gone);
  });

  it("doesn't take a whole name of six for a shortened one once its part is gone", () => {
    const drawn = sketch("Stairs", circle("disc", [0, 0], 20), ...chainWith(holeAbove));
    const [whole] = volumes(drawn, raised(below));
    const [withHole] = volumes(drawn, raised(above));
    expect(whole! - withHole!).toBeCloseTo(4 * Math.PI, 6);
    expect(rebuilt(drawn, raised(above), ...drill(lower)).why).toMatch(gone);
    // Nor the other way round: it can also be the name of the one above, as long as the sketch has that.
    expect(rebuilt(drawn, raised(below), ...drill(lower)).why).toMatch(gone);
    expect(rebuilt(drawn, raised(below, above), ...drill(lower)).why).toMatch(gone);
  });

  it("nor where it was of two regions that went together", () => {
    const divider = line("d", [0, -6], [0, -20]);
    const drawn = sketch("Stairs", circle("disc", [0, 0], 20), ...chainWith(holeAbove, divider));
    const both = [below, region(5, -12)];
    expect(volumes(drawn, raised(...both))).toHaveLength(1);
    expect(rebuilt(drawn, raised(above), ...drill(lower)).why).toMatch(gone);
    const top = made("CAP_FACE", "FACE", "Up/opExtrude", {
      isStart: false,
      ...from(...["disc", "s0", "s1", "s2", "s3", "s4"].map(curve)),
    });
    const onTop = feature("Top", "newSketch", [picks("sketchPlane", top)], {
      btType: "BTMSketch-151",
      entities: [circle("t", [0, 0], 1)],
      constraints: [],
    });
    expect(rebuilt(drawn, raised(above), onTop).why).toMatch(gone);
  });

  it("nor one of two regions with the same shortened name for the other", () => {
    const drawn = sketch(
      "Stairs",
      circle("disc", [0, 0], 20),
      ...chainWith(holeAbove, circle("other", [-5, -14], 1)),
    );
    for (const one of [above, below])
      expect(rebuilt(drawn, raised(one), ...drill(lower)).why).toMatch(gone);
  });

  // Six lines from (-20, 0) to (20, 0), up and down.
  const zigzag = [-20, -12, -6, 0, 6, 12, 20].map((x, i): Spot => [x, i % 2 ? 2 : 0]);
  const zig = zigzag.slice(1).map((to, i) => line(`z${i}`, zigzag[i]!, to));
  const across = (...between: NonNullable<FeatureJson["entities"]>) =>
    sketch("Stairs", ...zig.slice(0, 3), ...between, ...zig.slice(3));
  const byZig = ["z0", "z1", "z2", "z3", "z4", "z5"];
  const onEnd = (names: string[]) =>
    feature(
      "Top",
      "newSketch",
      [
        picks(
          "sketchPlane",
          made("CAP_FACE", "FACE", "Up/opExtrude", {
            isStart: false,
            ...from(...names.map(curve)),
          }),
        ),
      ],
      { btType: "BTMSketch-151", entities: [circle("t", [0, 0], 1)], constraints: [] },
    );

  it("nor one side of a line for the other, when both have the same curves around them", () => {
    const disc = across(circle("disc", [0, 0], 20));
    for (const y of [-10, 10]) {
      const up = [disc, raised(region(0, y))];
      expect(volumes(...up)).toHaveLength(1);
      expect(rebuilt(...up, ...drill(bodyOf(...byZig))).why).toMatch(gone);
      expect(rebuilt(...up, onEnd(byZig)).why).toMatch(gone);
    }
    // With nothing on the other side, it's clear.
    const half = across(line("a", [20, 0], [0, -30]), line("b", [0, -30], [-20, 0]));
    expect(rebuilt(half, extrude("Up", "Stairs", "1 mm"), onEnd(byZig)).why).toBe("");
  });

  it("nor for two regions together on the other side of it", () => {
    const side = (name: string, y: number) => {
      const corners: Spot[] = [
        [20, 0],
        [20, y],
        [-20, y],
        [-20, 0],
      ];
      return corners.slice(1).map((to, i) => line(`${name}${i}`, corners[i]!, to));
    };
    const drawn = sketch(
      "Stairs",
      line("low", [0, 2], [0, -20]),
      ...zig.slice(0, 3),
      ...side("u", 12),
      ...side("d", -20),
      ...zig.slice(3),
      line("high", [0, 2], [0, 12]),
    );
    for (const y of [-10, 8]) {
      const up = [drawn, raised(region(-10, y), region(10, y))];
      expect(volumes(...up)).toHaveLength(1);
      expect(rebuilt(...up, ...drill(bodyOf(...byZig))).why).toMatch(gone);
      expect(rebuilt(...up, onEnd(byZig)).why).toMatch(gone);
    }
  });

  it("knows a round plate by its holes, and still when a later sketch has its outline", () => {
    // Its name could also be that of the plate with a hole in the middle of the list filled in.
    const holes = [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
      circle(`h${i}`, [14 * Math.cos((i * Math.PI) / 4), 14 * Math.sin((i * Math.PI) / 4)], 2),
    );
    const drawn = sketch("Stairs", circle("disc", [0, 0], 20), ...holes);
    const plate = bodyOf("disc", "h0", "h1", "h5", "h6", "h7");
    const later = feature(
      "Later",
      "newSketch",
      [written("sketchPlane", 'qCapEntity(makeId("Up"), CapType.END, EntityType.FACE)')],
      { btType: "BTMSketch-151", entities: [circle("l", [0, 0], 3)], constraints: [] },
    );
    const up = [drawn, raised(region(0, 0)), later];
    expect(
      volumes(
        ...up,
        sketch("Holes", circle("h", [0, 0], 1)),
        extrude("Cut", "Holes", "1 mm", picks("booleanScope", plate)),
      ),
    ).toEqual(near((400 - 32 - 1) * Math.PI));
  });

  it("nor what's left of a part that was cut in two", () => {
    const drawn = sketch("Stairs", circle("disc", [0, 0], 20), ...chainWith(holeAbove));
    const slot = [
      sketch(
        "Slot",
        line("l0", [3, 0], [5, 0]),
        line("l1", [5, 0], [5, 25]),
        line("l2", [5, 25], [3, 25]),
        line("l3", [3, 25], [3, 0]),
      ),
      feature("Split", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "REMOVE"),
        regionsOf("Slot"),
        choice("endBound", "BoundingType", "BLIND"),
        amount("depth", "1 mm"),
        flag("defaultScope", true),
      ]),
    ];
    const dropped = feature("Drop", "deleteBodies", [
      written("entities", "qClosestTo(qAllSolidBodies(), vector(20, 14, 0) * millimeter)"),
    ]);
    const left = [drawn, raised(region(-5, 12)), ...slot];
    expect(volumes(...left)).toHaveLength(2);
    expect(volumes(...left, dropped)).toHaveLength(1);
    const top = onEnd(["disc", "s0", "s1", "s2", "s3", "s4"]);
    expect(rebuilt(...left, dropped, top).why).toMatch(gone);
  });

  it("nor a piece of a part for all of it", () => {
    // The stair with its upper corner cut off, by a line between the third and fourth curve.
    const steps = stair("a", 0, 3);
    const drawn = sketch(
      "Stairs",
      ...steps.slice(0, 3),
      line("clip", [25, 30], [30, 25]),
      ...steps.slice(3),
    );
    const name = bodyOf("a0", "a1", "a2", "a5", "a6", "a7");
    const holes = [
      sketch("Holes", circle("h", [15, 5], 2)),
      extrude("Cut", "Holes", "1 mm", picks("booleanScope", name)),
    ];
    const both = [drawn, raised(region(15, 5), region(29, 29))];
    expect(volumes(...both)).toEqual(near(LONG));
    expect(rebuilt(...both, ...holes).why).toMatch(gone);
  });

  it("nor with an outline that the sketch has from the face it's on", () => {
    const base = [sketch("Base", circle("disc", [0, 0], 20)), extrude("Under", "Base", "1 mm")];
    const drawn = feature(
      "Stairs",
      "newSketch",
      [written("sketchPlane", 'qCapEntity(makeId("Under"), CapType.END, EntityType.FACE)')],
      { btType: "BTMSketch-151", entities: chainWith(holeAbove), constraints: [] },
    );
    const disc = made("SKETCH_ENTITY", "EDGE", "Base/wireOp", { sketchEntityId: "disc" });
    const at = (x: number, y: number) =>
      `qContainsPoint(qCreatedBy(makeId("Stairs"), EntityType.FACE), vector(${x}, ${y}, 1) * millimeter)`;
    const own = ["s0", "s1", "s2", "s3", "s4"].map(curve);
    for (const curves of [
      [disc, ...own],
      [...own, disc],
    ]) {
      const pick = made("SWEPT_BODY", "BODY", "Up/opExtrude", from(...curves));
      const cutIt = drill(pick);
      expect(rebuilt(...base, drawn, raised(at(5, 12)), ...cutIt).why).toMatch(gone);
    }
  });

  it("doesn't take the corner of six curves for one where a seventh meets them", () => {
    // Six circles through (-10, 0) and (10, 0), and one that touches the first of them at (10, 0) only.
    const through = [0, 5, 10, -5, -10, 15].map((y, i) =>
      circle(`t${i}`, [0, y], Math.hypot(10, y)),
    );
    const drawn = sketch(
      "Stairs",
      ...through.slice(0, 3),
      circle("extra", [7, 0], 3),
      ...through.slice(3),
    );
    const corner = made(
      "SWEPT_EDGE",
      "EDGE",
      "Up/opExtrude",
      from(...["t0", "t1", "t2", "t3", "t4", "t5"].map(curve)),
    );
    const round = feature("Round", "fillet", [
      choice("filletType", "FilletType", "EDGE"),
      picks("entities", corner),
      amount("radius", "0.02 mm"),
    ]);
    expect(rebuilt(drawn, raised(region(-9.5, -1)), round).why).toBe("");
    expect(rebuilt(drawn, raised(region(9.5, -1)), round).why).toMatch(gone);
  });

  it("doesn't take the chamfer of a corner of six curves for one of another", () => {
    // Six lines meet in the middle of a disc, and a seventh may, too. Two quarters have none in them.
    const spokes = [0, 90, 120, 180, 270, 300].map((angle, i) => {
      const at = (angle * Math.PI) / 180;
      return line(`p${i}`, [0, 0], [10 * Math.cos(at), 10 * Math.sin(at)]);
    });
    const wheel = (from_: number) =>
      sketch(
        "Stairs",
        ...spokes.slice(0, 3),
        line("extra", [-from_, from_], [-7, 7]),
        circle("disc", [0, 0], 10),
        ...spokes.slice(3),
      );
    const six = from(...["p0", "p1", "p2", "p3", "p4", "p5"].map(curve));
    const middle =
      'qContainsPoint(qCreatedBy(makeId("Up"), EntityType.EDGE), vector(0, 0, 0.5) * millimeter)';
    const bevel = feature("Bevel", "chamfer", [
      choice("chamferType", "ChamferType", "EQUAL_OFFSETS"),
      written("entities", middle),
      amount("width", "0.1 mm"),
    ]);
    const onBevel = feature(
      "Top",
      "newSketch",
      [picks("sketchPlane", made("BLEND_FACE", "FACE", "Bevel/opChamfer", six))],
      { btType: "BTMSketch-151", entities: [circle("t", [0, 0], 0.01)], constraints: [] },
    );
    const part = (from_: number, x: number, y: number) => [
      wheel(from_),
      raised(region(x, y)),
      bevel,
    ];
    expect(rebuilt(...part(1, 4, 3)).why).toBe("");
    expect(rebuilt(...part(0, -4, -3)).why).toBe("");
    expect(rebuilt(...part(1, 4, 3), onBevel).why).toBe("");
    expect(rebuilt(...part(0, -4, -3), onBevel).why).toMatch(gone);
  });

  it.each([
    ["other six of its edges", ["a0", "a1", "a2", "a3", "a6", "a7"]],
    ["fewer", ["a0", "a1", "a6", "a7"]],
    ["seven", ["a0", "a1", "a2", "a4", "a5", "a6", "a7"]],
    ["edges of two parts", ["a0", "a1", "a2", "b5", "b6", "b7"]],
  ])("stops at a name with %s", (_, names) => {
    expect(rebuilt(...cut(bodyOf(...names))).why).toMatch(/fits nothing in the local model/);
  });
});

describe("several picks saved as one", () => {
  const [a, b] = [
    bodyOf("a0", "a1", "a2", "a5", "a6", "a7"),
    bodyOf("b0", "b1", "b2", "b5", "b6", "b7"),
  ];
  it("takes all of them", () => {
    const both = { queryType: "UNION", subqueries: [a, b] };
    expect(volumes(...cut(both))).toEqual(near(SHORT, LONG - HOLE_A, LONG - HOLE_B));
    expect(
      volumes(
        ...cut({
          queryType: "UNION",
          subqueries: [both, bodyOf("c0", "c1", "c2", "c3", "c4", "c5")],
        }),
      ),
    ).toEqual(near(SHORT - HOLE_C, LONG - HOLE_A, LONG - HOLE_B));
  });

  it("stops where one of them is gone, at a union of nothing, and at others than a union", () => {
    expect(rebuilt(...cut({ queryType: "UNION" })).why).toMatch(/union without its picks/);
    expect(rebuilt(...cut({ queryType: "UNION", subqueries: [] })).run.complete).toBe(false);
    const gone = bodyOf("a0", "a1");
    expect(rebuilt(...cut({ queryType: "UNION", subqueries: [a, gone] })).why).toMatch(
      /fits nothing/,
    );
    expect(rebuilt(...cut({ queryType: "INTERSECTION", subqueries: [a, b] })).why).toMatch(
      /holding a QueryType is not supported/,
    );
  });
});

describe("sizes with PI", () => {
  const box = (depth: string) => [
    sketch("Stairs", ...stair("a", 0, 1)),
    extrude("Up", "Stairs", depth),
  ];
  it.each([
    ["60 * 5 mm / PI", 300 / Math.PI],
    ["PI mm", Math.PI],
    ["(PI * 10 mm + 2 mm) / 2", (10 * Math.PI + 2) / 2],
    ["cos(PI rad / 3) * 8 mm", 4],
    ["2 * PI * 1 mm", 2 * Math.PI],
  ])("reads %s", (depth, height) => {
    expect(volumes(...box(depth))).toEqual(near(100 * height));
  });
  it.each(["2 PI mm", "PI 2 mm", "3 mm PI", "Pi * 1 mm"])("stops at %s", (depth) => {
    expect(rebuilt(...box(depth)).why).toMatch(/expression.*is not supported/);
  });
});

describe("copies of a whole part", () => {
  // A rod repeated by its feature, which std does by patterning all of its faces.
  const rods = (distance: string) => [
    sketch("Rod", circle("rod", [0, 0], 5)),
    extrude("Raised", "Rod", "10 mm"),
    feature("Row", "linearPattern", [
      choice("patternType", "PatternType", "FEATURE"),
      {
        btType: "BTMParameterFeatureList-1749",
        parameterId: "instanceFunction",
        featureIds: ["Raised"],
      },
      written("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      amount("distance", distance),
      { ...amount("instanceCount", "3"), isInteger: true },
      flag("oppositeDirection", false),
      flag("isCentered", false),
      flag("hasSecondDir", false),
    ]),
  ];
  const ROD = 250 * Math.PI;
  const copyOf = (instanceName: string) =>
    made("COPY", "BODY", "Row/faces/opPattern", {
      instanceName,
      derivedFrom: made(
        "SWEPT_BODY",
        "BODY",
        "Raised/opExtrude",
        from(made("SKETCH_ENTITY", "EDGE", "Rod/wireOp", { sketchEntityId: "rod" })),
      ),
    });
  const bore = (scope: Saved) => [
    // Another size in each, so that a volume tells which one was cut.
    sketch("Bores", circle("a", [0, 0], 1), circle("b", [20, 0], 2), circle("c", [40, 0], 3)),
    extrude("Bored", "Bores", "10 mm", picks("booleanScope", scope)),
  ];

  it("finds each by its number and by the part it is of", () => {
    expect(volumes(...rods("20 mm"))).toEqual(near(ROD, ROD, ROD));
    expect(volumes(...rods("20 mm"), ...bore(copyOf("1")))).toEqual(
      near(ROD, ROD, ROD - 40 * Math.PI),
    );
    expect(volumes(...rods("20 mm"), ...bore(copyOf("2")))).toEqual(
      near(ROD, ROD, ROD - 90 * Math.PI),
    );
    expect(rebuilt(...rods("20 mm"), ...bore(copyOf("3"))).run.complete).toBe(false);
  });

  it("doesn't make parts of copies that overlap", () => {
    // Two overlaps, each of two circles of 5 mm with their middles 8 mm apart.
    const overlap = 10 * (50 * Math.acos(0.8) - 24);
    expect(volumes(...rods("8 mm"))).toEqual(near(3 * ROD - 2 * overlap));
  });
});
