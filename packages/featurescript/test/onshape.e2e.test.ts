import { describe, expect, it } from "vite-plus/test";
import type { FeatureJson } from "../src/replay/FeatureList.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { FsFault } from "../src/runtime/Errors.ts";
import type { FsValue } from "../src/runtime/Value.ts";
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

  it("takes no axis from several edges, however alike they are", () => {
    const lines = ["front", "back"].map(
      (side) => `sketchEntityQuery(makeId("N_next_sketch_1"), EntityType.EDGE, "${side}")`,
    );
    for (const query of [
      'qCreatedBy(makeId("A_through_1"), EntityType.EDGE)',
      `qUnion([${lines.join(", ")}])`,
    ])
      expect(() => ask(`return evAxis(context, { "axis" : ${query} });`)).toThrow(/several edges/);
    expect(ask(`return evAxis(context, { "axis" : ${lines[0]} }).direction[0];`)).toBeCloseTo(1, 9);
  });
});
