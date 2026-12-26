import { OnshapeFeature } from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { inputsOf, isObject } from "./feature.ts";
import { readFormula } from "./formula.ts";
import { readSteps } from "./steps.ts";

// Failures these guard against: a formula becomes a number, or means something else than what was written; a sketch
// is defined twice or not wholly; sides that are only equal by chance are tied; a size points to the wrong side; an
// outline that somebody else dimensioned is drawn over; a step that is not understood is skipped or guessed.

const decode = Schema.decodeUnknownSync(OnshapeFeature);
const lengths = new Map([
  ["w", 0.04],
  ["h", 0.02],
]);
const read = (steps: string, before: ReadonlyArray<OnshapeFeature> = []) =>
  readSteps(steps, before, () => lengths);
const edits = (steps: string, before?: ReadonlyArray<OnshapeFeature>) =>
  Result.getOrThrow(read(steps, before));
const refusal = (steps: string, before?: ReadonlyArray<OnshapeFeature>) => {
  const result = read(steps, before);
  return Result.isFailure(result) ? result.failure : "accepted";
};
const list = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []);
const sketchOf = (outlines: string, before?: ReadonlyArray<OnshapeFeature>) => {
  const [first] = edits(`sketch s on Top\n${outlines}`, before);
  return first?.action === "add" ? first.feature : {};
};
/** Each size of a sketch as `name = formula`, and the side it points to if it has one. */
const sizes = (sketch: { readonly [key: string]: unknown }) =>
  list(sketch.constraints).flatMap((one) => {
    const inputs = inputsOf(one.parameters);
    const formula = inputs.get("length")?.expression;
    const side = inputs.get("alignment")?.value;
    return typeof formula === "string"
      ? [`${String(one.entityId)} = ${formula}${side === "ALIGNED" ? " before the origin" : ""}`]
      : [];
  });

describe("lengths in steps", () => {
  it.each([
    ["12", "12 mm", 12],
    ["1.5 in", "38.1 mm", 38.1],
    ["#w", "#w", 40],
    ["#w - 10", "#w - 10 mm", 30],
    ["#w / 2 + 3", "#w / 2 + 3 mm", 23],
    ["(#w - 10) / 2", "(#w - 10 mm) / 2", 15],
    ["#w - (#h - 5)", "#w - (#h - 5 mm)", 25],
    ["2 * #h - 1 cm", "2 * #h - 1 cm", 30],
    ["-#h", "-#h", -20],
    ["#w + 2 * 3", "#w + 2 * 3 * 1 mm", 46],
  ])("reads %s", (written, text, mm) => {
    const formula = readFormula(written, lengths);
    expect(formula.text).toBe(text);
    expect(formula.mm).toBeCloseTo(mm, 9);
  });

  it.each(["", "#nix", "#w * #h", "10 / #w", "(#w", "abc", "10 mm 5", "3..4"])(
    "refuses %j",
    (written) => {
      expect(() => readFormula(written, lengths)).toThrow();
    },
  );
});

describe("sketches from steps", () => {
  /** How many numbers an entity leaves free, and how many each constraint takes. */
  const FREE = { line: 4, arc: 5, circle: 3 };
  const TAKES: Readonly<Record<string, number>> = { COINCIDENT: 2 };
  it.each([
    "  rect r 0,0 60 x 40",
    "  rect r center #w / 2,0 #w x #h",
    "  circle c 10,20 d 8",
    "  circle c 0,0 d #h",
    "  circle c 30,0 d 8 x6 around 0,0",
    "  poly p 0,0 40,0 40,10 0,30",
    "  poly p -10,-10 30,0 5,25",
    "  slot g 10,10 50,10 w 8",
    "  slot g 0,0 0,#w w #h / 2",
    "  slot g 10,10 50,40 w 8",
    "  rect r 0,0 60 x 40\n  circle c 10,10 d 5\n  slot g 30,10 30,30 w 4",
  ])("defines everything exactly once: %s", (outlines) => {
    const sketch = sketchOf(outlines);
    const free = list(sketch.entities).reduce((sum, one) => {
      const isLine = isObject(one.geometry) && String(one.geometry.btType).includes("Line");
      return sum + FREE[isLine ? "line" : "startParam" in one ? "arc" : "circle"];
    }, 0);
    const taken = list(sketch.constraints).reduce(
      (sum, { constraintType }) => sum + (TAKES[String(constraintType)] ?? 1),
      0,
    );
    expect(taken).toBe(free);
    const names = list(sketch.constraints).map(({ entityId }) => entityId);
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps the formulas, under names that can be set, and on the side where they are drawn", () => {
    expect(sizes(sketchOf("  rect r 5,-10 #w x #h\n  circle c #w / 2 - 8,-#h d 6"))).toEqual([
      "r.width = #w",
      "r.height = #h",
      "r.x = 5 mm",
      "r.y = 10 mm before the origin",
      "c.diameter = 6 mm",
      "c.x = #w / 2 - 8 mm",
      "c.y = #h before the origin",
    ]);
  });

  it("does not tie sides that are only level or upright by chance", () => {
    const kinds = (outline: string) =>
      list(sketchOf(outline).constraints)
        .map(({ constraintType }) => constraintType)
        .filter((one) => one === "VERTICAL" || one === "HORIZONTAL");
    // The right side runs from #w, which is 40 now, to 40.
    expect(kinds("  poly p 1,1 #w,1 40,20 1,20")).toEqual(["HORIZONTAL", "HORIZONTAL", "VERTICAL"]);
    expect(kinds("  poly p 1,1 40,1 40,20 1,20")).toHaveLength(4);
  });
});

describe("steps", () => {
  const drawn = () =>
    edits("sketch s on Top\n  rect r 0,0 60 x 40\n  circle c 10,10 d 5\nextrude p s 6").flatMap(
      (one) => (one.action === "add" ? [decode(one.feature)] : []),
    );

  it("writes one feature for a sketch that later lines go on with", () => {
    expect(
      edits("sketch s on Top\n  rect r 0,0 60 x 40\n\nrevolve p s around X // turned").map(
        ({ action }) => action,
      ),
    ).toEqual(["add", "add"]);
  });

  it("changes an outline whole, and leaves the others and their sizes alone", () => {
    const [edit, ...more] = edits("change s\n  circle c 20,10 d #h", drawn());
    expect(more).toEqual([]);
    expect(edit).toMatchObject({ action: "replace", featureId: "s" });
    expect(edit?.action === "replace" && sizes(edit.feature)).toEqual([
      "r.width = 60 mm",
      "r.height = 40 mm",
      "c.diameter = #h",
      "c.x = 20 mm",
      "c.y = 10 mm",
    ]);
  });

  it("does not draw over sizes that somebody else gave, and says which can be set", () => {
    const [sketch, ...rest] = drawn();
    const constraints = list(sketch!.constraints).map((one) =>
      one.entityId === "c.x" ? { ...one, entityId: "Fx1" } : one,
    );
    const before = [decode({ ...sketch, constraints }), ...rest];
    expect(refusal("change s\n  circle c 20,10 d 5", before)).toContain(
      "the sizes Fx1 = 10 mm. Set one of those: set s Fx1",
    );
    const [set] = edits("set s Fx1 20", before);
    expect(set?.action === "replace" && sizes(set.feature)).toContain("Fx1 = 20 mm");
  });

  it.each([
    ["banana", 'Step 1: "banana" is not understood'],
    ["sketch s on Topp", "there is no face Topp"],
    [
      "sketch s on Top\n  rect r 0,0 60",
      'Step 2: "rect r 0,0 60" is not understood. An outline is rect',
    ],
    ["sketch s on Top\n  rect r 0,0 6 x 6\n  rect r 1,1 2 x 2", "Step 3: the sketch already has r"],
    ["sketch s on Top\n  poly p 0,0 5,0 5,0 0,5", "two corners of p are the same"],
    ["extrude p s 5", "there is no sketch s"],
    ["sketch Top on Top", "the name Top is taken"],
    ['raw {"a": 1', "does not end"],
    ['raw {"a": 1}', "needs a feature with featureId"],
    ["delete x", "there is no step x"],
    ["// nothing", "There are no steps"],
  ])("refuses %j and says why", (steps, why) => {
    expect(refusal(steps)).toContain(why);
  });

  it("says how to move an outline that has no place of its own yet", () => {
    const [sketch, ...rest] = drawn();
    const before = [decode({ ...sketch, constraints: [] }), ...rest];
    expect(refusal("set s c.x 20", before)).toContain("Draw it anew instead: change s");
    expect(refusal("set p width 20", before)).toContain("p has no size width. It has depth");
  });
});
