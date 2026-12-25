import { describe, expect, it } from "vite-plus/test";
import { readSavedPick, writeSavedPick } from "../src/geometry/SavedPick.ts";
import type { Entity } from "../src/geometry/Model.ts";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import type { Rebuild } from "../src/replay/PartStudio.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";

/**
 * Picks made on a rebuilt shape, written as queries for a feature list.
 *
 * Ways this goes wrong: the query names another face or edge than the picked one, here or in
 * Onshape; it does once a size has changed, or once a later feature is there; it's written for
 * something no query names for certain (a piece of a cut face, faces that merged, a copy, a
 * rounding), or for something that isn't in the shape; its text isn't what Onshape would write; a
 * face a cut left is described as one a feature added, or the other way round.
 *
 * And for the queries by a feature's name, which are all a caller gets unless it asks for more: one
 * is written in a form Onshape hasn't been seen to take; it finds more once there's a second face or
 * region (it must be refused as soon as it does); it turns into another face once a size changes,
 * because the one it names is gone and one that wasn't there is; it's resolved without the checks a feature's own
 * input gets, so it's written where a replayed feature would stop.
 */

const runtime = await FeatureScriptRuntime.withGeometry();
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';
const sketchOn = (id: string, plane: string, entities: NonNullable<FeatureJson["entities"]>) =>
  feature(id, "newSketch", [written("sketchPlane", plane)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });
const extrude = (id: string, sketch: string, operation: string, depth: string) =>
  feature(id, "extrude", [
    choice("bodyType", "ExtendedToolBodyType", "SOLID"),
    choice("operationType", "NewBodyOperationType", operation),
    regionsOf(sketch),
    choice("endBound", "BoundingType", "BLIND"),
    flag("oppositeDirection", false),
    amount("depth", depth),
    flag("defaultScope", true),
  ]);
const box = (id: string, [x1, y1]: [number, number], [x2, y2]: [number, number]) =>
  sketchOn(id, TOP, [
    line("front", [x1, y1], [x2, y1]),
    line("right", [x2, y1], [x2, y2]),
    line("back", [x2, y2], [x1, y2]),
    line("left", [x1, y2], [x1, y1]),
  ]);

/** A `width` x 40 plate, a round boss on it, and a round hole through it. */
const part = (width = 60, thickness = "10 mm") => [
  box("Plate_1", [0, 0], [width, 40]),
  extrude("Plate_2", "Plate_1", "NEW", thickness),
  sketchOn("Boss_1", 'qCapEntity(makeId("Plate_2"), CapType.END, EntityType.FACE)', [
    circle("boss", [30, 20], 8),
  ]),
  extrude("Boss_2", "Boss_1", "ADD", "5 mm"),
  sketchOn("Hole_1", TOP, [circle("hole", [10, 10], 2)]),
  extrude("Hole_2", "Hole_1", "REMOVE", "80 mm"),
];
const rebuild = (features: readonly FeatureJson[]) => {
  const run = runtime.partStudio().rebuild({ features });
  expect(run.features.at(-1)!.status, run.features.at(-1)!.fault?.message).toBe("OK");
  return run;
};

const round = (n: number) => Math.round(n * 1e6) / 1e6;
/** Where a face or edge is and how big: middle and area or length, in millimeters. */
function measured({ oc }: Rebuild, entity: Entity): readonly number[] {
  const props = new oc!.GProp_GProps();
  if (entity.type === "FACE") oc!.BRepGProp.SurfaceProperties(entity.shape, props, false, false);
  else oc!.BRepGProp.LinearProperties(entity.shape, props, false, false);
  const at = props.CentreOfMass();
  const scale = entity.type === "FACE" ? 1e6 : 1e3;
  return [at.X() * 1e3, at.Y() * 1e3, at.Z() * 1e3, props.Mass() * scale].map(round);
}
const solidParts = (run: Rebuild) =>
  [...run.geometry!.entities.values()].filter(
    ({ type, bodyType }) => bodyType === "SOLID" && (type === "FACE" || type === "EDGE"),
  );
/** Where the one face or edge with this pick is in another rebuild. */
const found = (run: Rebuild, query: string) => {
  const again = solidParts(run).filter((entity) => {
    const pick = run.pick(entity.id, { saved: true });
    return "query" in pick && pick.query === query;
  });
  expect(again).toHaveLength(1);
  return measured(run, again[0]!);
};

describe("writing a pick", () => {
  it("names a part by the feature that first made it, unless that made another one too", () => {
    const names = (features: readonly FeatureJson[]) => {
      const run = rebuild(features);
      const solids = [...run.geometry!.entities.values()].filter(
        ({ type, bodyType }) => type === "BODY" && bodyType === "SOLID",
      );
      return solids.map(({ id }) => run.pick(id));
    };
    const plate = { query: 'qCreatedBy(makeId("Plate_2"), EntityType.BODY)' };
    // The boss was joined to it, and the hole cut from it.
    expect(names(part())).toEqual([plate]);
    const beside = (operation: string) => [
      ...part(),
      box("Beside_1", [100, 0], [120, 20]),
      extrude("Beside_2", "Beside_1", operation, "10 mm"),
    ];
    expect(names(beside("NEW"))).toEqual([
      plate,
      { query: 'qCreatedBy(makeId("Beside_2"), EntityType.BODY)' },
    ]);
    // A slot right across makes two parts of it.
    const slot = [
      box("Slot_1", [10, -10], [14, 50]),
      extrude("Slot_2", "Slot_1", "REMOVE", "80 mm"),
    ];
    const halves = names([...part(), ...slot]);
    expect(halves).toHaveLength(2);
    for (const half of halves) expect(half).toHaveProperty("refused");
  });

  it("names planes, sketches and end faces the way an agent does, and leaves the rest", () => {
    const names = (run: Rebuild) => {
      const all = [...run.geometry!.entities.values()].filter(({ type }) => type !== "BODY");
      const written: Record<string, readonly number[] | null> = {};
      let refused = 0;
      for (const entity of all) {
        const pick = run.pick(entity.id);
        if ("refused" in pick) {
          if (entity.bodyType === "SOLID" && entity.type !== "VERTEX") {
            expect(pick.refused).toMatch(/hasn't been checked yet/);
            refused++;
          }
          continue;
        }
        expect(written).not.toHaveProperty([pick.query]);
        written[pick.query] = entity.bodyType === "SOLID" ? measured(run, entity) : null;
      }
      return { written, refused };
    };
    const { written, refused } = names(rebuild(part()));
    const cap = (id: string, end: string) =>
      `qCapEntity(makeId("${id}"), CapType.${end}, EntityType.FACE)`;
    const curves = ["front", "right", "back", "left"];
    expect(Object.keys(written).toSorted()).toEqual(
      [
        'qCreatedBy(makeId("Origin"), EntityType.VERTEX)',
        ...["Front", "Right", "Top"].map((id) => `qCreatedBy(makeId("${id}"), EntityType.FACE)`),
        ...["Plate_1", "Boss_1", "Hole_1"].map((id) => `qSketchRegion(makeId("${id}"), false)`),
        ...curves.map((id) => `sketchEntityQuery(makeId("Plate_1"), EntityType.EDGE, "${id}")`),
        ...curves.flatMap((id) =>
          ["start", "end"].map(
            (end) => `sketchEntityQuery(makeId("Plate_1"), EntityType.VERTEX, "${id}.${end}")`,
          ),
        ),
        'sketchEntityQuery(makeId("Boss_1"), EntityType.EDGE, "boss")',
        'sketchEntityQuery(makeId("Boss_1"), EntityType.VERTEX, "boss.center")',
        'sketchEntityQuery(makeId("Hole_1"), EntityType.EDGE, "hole")',
        'sketchEntityQuery(makeId("Hole_1"), EntityType.VERTEX, "hole.center")',
        cap("Plate_2", "START"),
        cap("Plate_2", "END"),
        cap("Boss_2", "END"),
      ].toSorted(),
    );
    expect(written[cap("Plate_2", "START")]![2]).toBe(0);
    expect(written[cap("Plate_2", "END")]![2]).toBe(10);
    expect(written[cap("Boss_2", "END")]![2]).toBe(15);
    // The plate's four sides, the boss's and the hole's, and all 16 edges.
    expect(refused).toBe(6 + 16);
    // The same queries on a larger plate name the same things.
    const resized = names(rebuild(part(90, "14 mm"))).written;
    expect(Object.keys(resized).toSorted()).toEqual(Object.keys(written).toSorted());
    expect(resized[cap("Plate_2", "END")]![2]).toBe(14);
    expect(resized[cap("Boss_2", "END")]![2]).toBe(19);
  });

  it("refuses an end that could turn into another one once a size changes", () => {
    // Two pins from one sketch, one under a low block and one under a tall one. Only the pin that
    // stands out of its block has an end to pick; with other heights it's the other one.
    const pins = (left: string, right: string) =>
      rebuild([
        box("Left_1", [0, 0], [30, 30]),
        extrude("Left_2", "Left_1", "NEW", left),
        box("Right_1", [30, 0], [60, 30]),
        extrude("Right_2", "Right_1", "ADD", right),
        sketchOn("Pins_1", TOP, [circle("a", [15, 15], 4), circle("b", [45, 15], 4)]),
        extrude("Pins_2", "Pins_1", "ADD", "10 mm"),
      ]);
    for (const [left, right, x] of [
      ["5 mm", "20 mm", 15],
      ["20 mm", "7 mm", 45],
    ] as const) {
      const run = pins(left, right);
      const tops = solidParts(run).filter(
        (entity) => entity.type === "FACE" && measured(run, entity)[3] === round(16 * Math.PI),
      );
      expect(tops.map((top) => measured(run, top)[0])).toEqual([x]);
      expect(run.pick(tops[0]!.id)).toEqual({ refused: expect.stringMatching(/several ends/) });
      expect(run.pick(tops[0]!.id, { saved: true })).toHaveProperty("query");
    }
  });

  it("refuses a name that fits more than what was picked", () => {
    // Two rectangles in one sketch: two regions, and two parts with a top each.
    const twice = rebuild([
      sketchOn("Pair_1", TOP, [circle("one", [0, 0], 5), circle("two", [20, 0], 5)]),
      extrude("Pair_2", "Pair_1", "NEW", "10 mm"),
    ]);
    const said = [...twice.geometry!.entities.values()]
      .filter(
        ({ type, sketch, cap }) =>
          type === "FACE" && (cap !== null || (sketch !== null && sketch.entityId === null)),
      )
      .map(({ id }) => twice.pick(id));
    expect(said.length).toBeGreaterThanOrEqual(6);
    for (const pick of said) expect(pick).toHaveProperty("refused");
  });

  it("names every face and edge of a plate with a boss and a hole, and still does resized", () => {
    const [run, resized] = [rebuild(part()), rebuild(part(90, "14 mm"))];
    const picks = solidParts(run).map((entity) => ({
      entity,
      pick: run.pick(entity.id, { saved: true }),
    }));
    // 6 of the plate, the boss's side and top, the hole's side; 12 edges, and 2 circles of each.
    expect(picks.filter(({ entity }) => entity.type === "FACE")).toHaveLength(9);
    expect(picks.filter(({ entity }) => entity.type === "EDGE")).toHaveLength(16);
    const refused = picks.flatMap(({ entity, pick }) =>
      "refused" in pick ? [`${entity.type}: ${pick.refused}`] : [],
    );
    expect(refused).toEqual([]);
    const queries = picks.flatMap(({ pick }) => ("query" in pick ? [pick.query] : []));
    expect(new Set(queries).size).toBe(queries.length);
    for (const { entity, pick } of picks) {
      if (!("query" in pick)) continue;
      const [x, y, z, size] = measured(run, entity) as [number, number, number, number];
      const [u, v, w] = found(resized, pick.query) as [number, number, number];
      // It grew 30 to the right and 4 up; what's tied to the corner stays. The boss and the hole
      // take a little of a big face's middle with them.
      expect(
        [0, 15, 30].some((by) => Math.abs(u - x - by) < 2),
        pick.query,
      ).toBe(true);
      expect(Math.abs(v - y)).toBeLessThan(0.5);
      expect(size).toBeGreaterThan(0);
      expect(
        [0, 2, 4].some((by) => Math.abs(w - z - by) < 1e-6),
        pick.query,
      ).toBe(true);
      // Bottom stays bottom, and top stays top.
      if (z === 0) expect(w).toBe(0);
      if (z === 10) expect(w).toBe(14);
      if (x === 60) expect(u).toBe(90);
      if (x === 0) expect(u).toBe(0);
    }
  });

  it("gives a feature the picked geometry", () => {
    const run = rebuild(part());
    const top = solidParts(run).find((face) => measured(run, face)[2] === 15)!;
    const wall = solidParts(run).find(
      (edge) =>
        edge.type === "EDGE" &&
        measured(run, edge)[3] === round(16 * Math.PI) &&
        measured(run, edge)[2] === 10,
    )!;
    const [onTop, atFoot] = [top, wall].map(({ id }) => {
      const pick = run.pick(id, { saved: id === wall.id });
      if ("refused" in pick) throw new Error(pick.refused);
      return pick.query;
    }) as [string, string];
    const drilled = rebuild([
      ...part(),
      sketchOn("Pin_1", onTop, [circle("pin", [30, 20], 2)]),
      extrude("Pin_2", "Pin_1", "ADD", "3 mm"),
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "EDGE"),
        written("entities", atFoot),
        flag("tangentPropagation", true),
        choice("blendControlType", "BlendControlType", "RADIUS"),
        choice("crossSection", "FilletCrossSection", "CIRCULAR"),
        amount("radius", "1 mm"),
      ]),
    ]);
    const tops = solidParts(drilled).map((face) => measured(drilled, face)[2]);
    expect(Math.max(...(tops as number[]))).toBe(18);
    // The rounding's face, with the foot now 1 mm out from the boss.
    expect(
      solidParts(drilled).some((edge) => measured(drilled, edge)[3] === round(18 * Math.PI)),
    ).toBe(true);
  });

  it("refuses what no query names for certain", () => {
    const why = (
      features: readonly FeatureJson[],
      is: (at: readonly number[], entity: Entity) => boolean,
    ) => {
      const run = rebuild(features);
      const matching = solidParts(run).filter((entity) => is(measured(run, entity), entity));
      expect(matching.length).toBeGreaterThan(0);
      return matching.map(({ id }) => {
        expect(run.pick(id)).toHaveProperty("refused");
        const pick = run.pick(id, { saved: true });
        return "refused" in pick ? pick.refused : `written: ${pick.query}`;
      });
    };
    const face =
      (test: (at: readonly number[]) => boolean) =>
      (at: readonly number[], { type }: Entity) =>
        type === "FACE" && test(at);

    // A slot across the plate leaves its top in two pieces.
    const slotted = [
      box("Plate_1", [0, 0], [60, 40]),
      extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
      box("Slot_1", [20, -5], [30, 45]),
      feature("Slot_2", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "REMOVE"),
        regionsOf("Slot_1"),
        choice("endBound", "BoundingType", "BLIND"),
        flag("oppositeDirection", false),
        amount("depth", "20 mm"),
        flag("defaultScope", true),
      ]),
    ];
    for (const said of why(
      slotted,
      face(([, , z]) => z === 10),
    ))
      expect(said).toMatch(/cut or merged/);

    // A block flush with the plate's front: the two front faces become one.
    const flush = [
      box("Plate_1", [0, 0], [60, 40]),
      extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
      box("Block_1", [20, 0], [30, 10]),
      extrude("Block_2", "Block_1", "ADD", "20 mm"),
    ];
    for (const said of why(
      flush,
      face(([, y]) => y === 0),
    ))
      expect(said).toMatch(/cut or merged/);

    // A pattern's copies of the hole, and a rounding.
    const copied = [
      ...part(),
      feature("Row_1", "linearPattern", [
        choice("patternType", "PatternType", "FEATURE"),
        {
          btType: "BTMParameterFeatureList-1749",
          parameterId: "instanceFunction",
          featureIds: ["Hole_2"],
        },
        written("directionOne", 'qCreatedBy(makeId("Front"), EntityType.FACE)'),
        amount("distance", "20 mm"),
        { ...amount("instanceCount", "2"), isInteger: true },
        flag("oppositeDirection", true),
        flag("isCentered", false),
        flag("hasSecondDir", false),
      ]),
    ];
    for (const said of why(
      copied,
      face(([x, y]) => x === 10 && y === 30),
    ))
      expect(said).toMatch(/named by a pick yet/);
    const rounded = [
      box("Plate_1", [0, 0], [60, 40]),
      extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "EDGE"),
        written(
          "entities",
          'qParallelEdges(qCreatedBy(makeId("Plate_2"), EntityType.EDGE), vector(0, 0, 1))',
        ),
        flag("tangentPropagation", true),
        choice("blendControlType", "BlendControlType", "RADIUS"),
        choice("crossSection", "FilletCrossSection", "CIRCULAR"),
        amount("radius", "5 mm"),
      ]),
    ];
    for (const said of why(
      rounded,
      face(([x, y, , area]) => x! < 5 && y! < 5 && area! < 100),
    ))
      expect(said).toMatch(/named by a pick yet/);
    expect(rebuild(part()).pick("T9999")).toEqual({ refused: "It isn't part of this shape." });
  });

  it("writes text exactly as Onshape does", () => {
    // As Onshape saved it for the top of a round boss in a recorded test part.
    const saved =
      "%B5$QueryM6S12$disambiguationDataA1M2S12$disambiguationTypeS13$ORIGINAL_DEPENDENCYS9$originalsA1C0M5Sa$entityTypeBa$EntityTypeS4$EDGESb$historyTypeS8$CREATIONSb$operationIdB2$IdA1S11.6$F0e6NETG1EIktxA_1wireOpS9$queryTypeSd$SKETCH_ENTITYSe$sketchEntityIdS1$cR4C6S4$FACER6R7S7$isStartFR8CbA1S11.9$FY8eGwEqn96FmJ0_1opExtrudeRbS8$CAP_FACE";
    expect(writeSavedPick(readSavedPick(saved))).toBe(saved);
    // Numbers count by value.
    expect(readSavedPick("%A3D1.0S1$xD1.0E-5")).toEqual({
      kind: "array",
      items: [1, "x", 0.00001],
    });
    // The same boss, built here under the same ids.
    const run = rebuild([
      box("Plate_1", [0, 0], [60, 40]),
      extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
      sketchOn("F0e6NETG1EIktxA_1", 'qCapEntity(makeId("Plate_2"), CapType.END, EntityType.FACE)', [
        circle("c", [30, 20], 8),
      ]),
      extrude("FY8eGwEqn96FmJ0_1", "F0e6NETG1EIktxA_1", "ADD", "5 mm"),
    ]);
    const top = solidParts(run).find(
      (entity) => entity.type === "FACE" && measured(run, entity)[2] === 15,
    )!;
    expect(run.pick(top.id, { saved: true })).toEqual({
      query: `qCompressed(1.0,${JSON.stringify(saved)},id)`,
    });
  });
});
