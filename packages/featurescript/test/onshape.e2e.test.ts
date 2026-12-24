import { describe, expect, it } from "vite-plus/test";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { FsFault } from "../src/runtime/Errors.ts";
import type { FsValue } from "../src/runtime/Value.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";
import recording from "./recorded/made-by.json" with { type: "json" };

/**
 * What Onshape itself answered about one made-up Part Studio: blocks with cuts, bosses and joins,
 * and for each query the boxes of what it finds (low x y z, high x y z, in mm). The features and
 * answers are as Onshape returned them, except for their ids.
 *
 * Ways this goes wrong: a pick finds something else than in Onshape; one that is known to be right
 * stops again; one that isn't known to be right no longer stops.
 */
const runtime = await FeatureScriptRuntime.withGeometry();
const { features, questions } = recording as unknown as {
  readonly features: readonly FeatureJson[];
  readonly questions: readonly {
    readonly name: string;
    readonly query: string;
    readonly boxes: readonly string[];
    /** The engine doesn't know, or would get it wrong, and says so. */
    readonly stops?: true;
  }[];
};
const run = runtime.partStudio().rebuild({ features });
/** The studio with more features at the end, and why it stopped there, if it did. */
const goingOn = (...more: readonly FeatureJson[]): string => {
  const longer = runtime.partStudio().rebuild({ features: [...features, ...more] });
  const last = longer.features.at(-1)!;
  return last.fault?.message ?? last.statusEnum ?? "";
};
let modules = 0;
/** Calls a FeatureScript function of a context with the rebuilt studio. */
const ask = (body: string): FsValue => {
  const module = runtime.load(
    `recorded/${modules++}.fs`,
    `FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\nexport const it = function(context is Context) { ${body} };\n`,
  );
  return runtime.interpreter.callFunction(runtime.interpreter.topLevelValue(module, "it"), [
    run.context,
  ]);
};
/** The way a feature's input holds a pick, which is what makes a doubtful one stop. */
const picked = (query: string) => `(mergeMaps(${query}, {"replayedPick" : "asked 1"}) as Query)`;

const sketchOn = (
  plane: string,
  id = "On_1",
  entities: NonNullable<FeatureJson["entities"]> = [circle("dot", [0, 0], 1)],
) =>
  feature(id, "newSketch", [written("sketchPlane", plane)], {
    btType: "BTMSketch-151",
    entities,
    constraints: [],
  });

describe("what Onshape answered", () => {
  it("finds what Onshape found for every pick it doesn't stop at", () => {
    expect(run.complete).toBe(true);
    const found = (query: string): readonly string[] | "stops" => {
      try {
        const boxes = ask(`
          var found = [];
          for (var e in evaluateQuery(context, ${picked(query)}))
          {
              const b = evBox3d(context, { "topology" : e, "tight" : true });
              var corners = "";
              for (var x in concatenateArrays([b.minCorner, b.maxCorner]))
                  corners = corners ~ " " ~ (roundToPrecision(x / millimeter, 3) + 0);
              found = append(found, corners);
          }
          return found;`);
        return (boxes as readonly string[]).map((box) => box.trim()).toSorted();
      } catch (error) {
        if (error instanceof FsFault && error.reason === "unsupported-builtin") return "stops";
        throw error;
      }
    };
    expect(questions.map(({ name, query }) => [name, found(query)])).toEqual(
      questions.map(({ name, boxes, stops }) => [name, stops ? "stops" : boxes.toSorted()]),
    );
  });

  it("doesn't count what it isn't sure of on the way to an answer", () => {
    // The pocket has no ends, so the first of these is the block's, in an order that isn't known.
    const made = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.FACE)`;
    const ends = `qSubtraction(${made("A_pocket_1")}, qNonCapEntity(makeId("A_pocket_1"), EntityType.FACE))`;
    const first = `qNthElement(qUnion([${ends}, ${made("N_next_1")}]), 0)`;
    expect(goingOn(sketchOn(first))).toMatch(/order arbitrary/);
    // The widened pocket without its floor. Of the edges left at the top, two are the newer pocket's.
    const below = [
      sketchOn('qCreatedBy(makeId("Top"), EntityType.FACE)', "Trim_1", [
        line("s1", [190, -10], [250, -10]),
        line("s2", [250, -10], [250, 30]),
        line("s3", [250, 30], [190, 30]),
        line("s4", [190, 30], [190, -10]),
      ]),
      feature("Trim_2", "extrude", [
        choice("bodyType", "ExtendedToolBodyType", "SOLID"),
        choice("operationType", "NewBodyOperationType", "REMOVE"),
        regionsOf("Trim_1"),
        choice("endBound", "BoundingType", "BLIND"),
        flag("oppositeDirection", false),
        amount("depth", "7 mm"),
        flag("defaultScope", false),
        written("booleanScope", 'qCreatedBy(makeId("W_block_1"), EntityType.BODY)'),
      ]),
    ];
    expect(goingOn(...below)).toBe("");
    for (const query of ["qCreatedBy", "qNonCapEntity"])
      for (const pocket of ["W_old_1", "W_new_1"])
        expect(
          goingOn(
            ...below,
            feature("Round_1", "fillet", [
              written("entities", `${query}(makeId("${pocket}"), EntityType.EDGE)`),
              choice("blendControlType", "BlendControlType", "RADIUS"),
              amount("radius", "0.2 mm"),
            ]),
          ),
          `${query} ${pocket}`,
        ).toMatch(/isn't known/);
    // Taken loosely, the pocket's floor is an end, and the block's own faces are what's taken away.
    const nearest = `qClosestTo(qUnion([qGeometry(qNonCapEntity(makeId("A_pocket_1"), EntityType.FACE), GeometryType.PLANE), ${made("N_next_1")}]), vector(20, 10, 6) * millimeter)`;
    expect(
      goingOn(
        feature("Shift_1", "transform", [
          written("entities", 'qCreatedBy(makeId("N_next_1"), EntityType.BODY)'),
          choice("transformType", "TransformType", "TRANSLATION_DISTANCE"),
          amount("distance", "100 mm"),
          flag("oppositeDirectionEntity", false),
          flag("oppositeDirection", false),
          flag("makeCopy", false),
          written(
            "transformDirection",
            `qSubtraction(${made("N_next_1")}, qOwnedByBody(qOwnerBody(${nearest}), EntityType.FACE))`,
          ),
        ]),
      ),
    ).toMatch(/finds 6 faces where one is needed/);
    // Two planes for one sketch, one of them the pocket's floor.
    const floor =
      'qGeometry(qNonCapEntity(makeId("A_pocket_1"), EntityType.FACE), GeometryType.PLANE)';
    const right = 'qCreatedBy(makeId("Right"), EntityType.FACE)';
    const on = (...planes: string[]) =>
      goingOn(
        feature("On_1", "newSketch", [written("sketchPlane", ...planes)], {
          btType: "BTMSketch-151",
          entities: [circle("dot", [60, 10], 1)],
          constraints: [],
        }),
      );
    expect(on(floor)).toBe("");
    expect(on(floor, right)).toMatch(/its 2 picks find 2 faces where one is needed/);
    expect(on(right, floor)).toMatch(/its 2 picks find 2 faces where one is needed/);
  });

  it("takes no axis from several things, however alike they are", () => {
    const lines = ["front", "back"].map(
      (side) => `sketchEntityQuery(makeId("N_next_sketch_1"), EntityType.EDGE, "${side}")`,
    );
    for (const query of [
      'qCreatedBy(makeId("A_through_1"), EntityType.EDGE)',
      `qUnion([${lines.join(", ")}])`,
      `qUnion([${lines[0]}, qCreatedBy(makeId("A_through_1"), EntityType.FACE)])`,
      'qUnion([qCapEntity(makeId("N_next_1"), CapType.END, EntityType.FACE), qCreatedBy(makeId("A_through_1"), EntityType.FACE)])',
    ])
      expect(() => ask(`return evAxis(context, { "axis" : ${query} });`)).toThrow(/several things/);
    expect(ask(`return evAxis(context, { "axis" : ${lines[0]} }).direction[0];`)).toBeCloseTo(1, 9);
  });
});
