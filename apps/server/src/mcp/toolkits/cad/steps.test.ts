import { type CadDraft, OnshapeFeature } from "@t3tools/contracts";
import { type FeatureListJson, FeatureScriptRuntime } from "@t3tools/featurescript";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { lengthOf } from "./expression.ts";
import { inputsOf, isObject, type JsonObject } from "./feature.ts";
import { minus, plus, readFormula, times } from "./formula.ts";
import { lengthsBefore } from "./sketchDimensions.ts";
import { readSteps } from "./steps.ts";

// Failures these guard against: a formula becomes a number, or means something else than what was written; a sketch
// is defined twice or not wholly; sides that are only equal by chance are tied; a size points to the wrong side; an
// outline that somebody else dimensioned is drawn over; a step that is not understood is skipped or guessed; setting
// one size breaks what the step said of the rest; a length is worked out with variables as they are not there.

const decode = Schema.decodeUnknownSync(OnshapeFeature);
const lengths = new Map([
  ["w", 0.04],
  ["h", 0.02],
]);
const draft = {
  variableTables: [],
  variableStudios: [],
  variableChanges: [],
} as unknown as CadDraft;
/** `there` are lengths that no feature sets. */
const read = (steps: string, before: ReadonlyArray<OnshapeFeature> = [], there = lengths) =>
  readSteps(steps, before, (features) => new Map([...there, ...lengthsBefore(draft, features)]));
const edits = (steps: string, before?: ReadonlyArray<OnshapeFeature>, there?: typeof lengths) =>
  Result.getOrThrow(read(steps, before, there));
const refusal = (steps: string, before?: ReadonlyArray<OnshapeFeature>, there?: typeof lengths) => {
  const result = read(steps, before, there);
  return Result.isFailure(result) ? result.failure : "accepted";
};
/** The features after these steps. */
const after = (steps: string, before: ReadonlyArray<OnshapeFeature> = []) => {
  let features = [...before];
  for (const one of edits(steps, before, new Map()))
    if (one.action === "add") {
      const { afterFeatureId } = one;
      const at =
        afterFeatureId === undefined
          ? features.length
          : features.findIndex(({ featureId }) => featureId === afterFeatureId) + 1;
      features = features.toSpliced(at, 0, decode(one.feature));
    } else if (one.action === "replace")
      features = features.map((old) =>
        old.featureId === one.featureId ? decode(one.feature) : old,
      );
    else if (one.action === "delete")
      features = features.filter(({ featureId }) => featureId !== one.featureId);
  return features;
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

  it("means the same to somebody else who reads what it writes", () => {
    const atoms = ["#w", "#h", "3", "-#h", "(2 * 3)", "(4 / 2)", "(#w - 5)", "(-#h + 1)", "2 cm"];
    const signs = ["+", "-", "*", "/"];
    const written = atoms.flatMap((a) =>
      signs.flatMap((one) =>
        atoms.flatMap((b) => [
          `${a} ${one} ${b}`,
          `(${a} ${one} ${b}) / 2`,
          `9 - (${a} ${one} ${b})`,
        ]),
      ),
    );
    const formulas = written.flatMap((text) => {
      const one = Result.try(() => readFormula(text, lengths));
      return Result.isSuccess(one) ? [one.success] : [];
    });
    expect(formulas.length).toBeGreaterThan(400);
    const some = formulas.filter((_, at) => at % 9 === 0);
    const all = [
      ...formulas,
      ...some.flatMap((a) => some.flatMap((b) => [plus(a, b), minus(a, b)])),
      ...some.flatMap((a) => [times(a, 0.5), times(a, -0.25), minus(readFormula("0", lengths), a)]),
    ];
    const wrong = all.filter(
      ({ text, mm }) =>
        Math.abs((lengthOf(text, lengths) ?? Number.NaN) * 1000 - mm) >
        1e-6 * Math.max(1, Math.abs(mm)),
    );
    expect(wrong).toEqual([]);
    expect(all.filter((one) => Number.isNaN(one.mm))).toEqual([]);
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
  const FREE = { line: 4, arc: 5, circle: 3, point: 2 };
  const TAKES: Readonly<Record<string, number>> = { COINCIDENT: 2, MIDPOINT: 2 };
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
      if (!isObject(one.geometry)) return sum + FREE.point;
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

  it.each([
    ["extrude q s 5 add cut", "q can only be one of new, add, cut"],
    ["extrude q s 5 both back", "q can only be one of back, both"],
    ["revolve q s around X new 90 deg", "is not understood"],
    ['name p "Part" #oops', 'write name plate "Side plate"'],
    ['name p "Part" twice', 'write name plate "Side plate"'],
    ['delete p "Part"', "delete takes no name in quotes"],
    ["sketch a.b on Top", '"a.b" is no name for a step'],
    ["fillet f 0 p.along", "f has no size"],
    ["set p depth 0", "depth has to be more than 0"],
    ["set s r.width -5", "r has no size"],
    ["change s\n  circle c.d 1,1 d 2", "c.d is no name for an outline"],
    ["change s\n  circle axisX 1,1 d 2", "axisX is no name for an outline"],
    ["change s\n  slot c 0,0 10,0 w -2", "c has no size"],
    ["#k = 5\nchange s\n  circle c #k,0 d #k\n#k = -9", "With the lengths set here, c has no size"],
    ["#k = 5\nextrude q s #k\n#k = -5", "With the lengths set here, q has no depth"],
    [
      "#k = 5\nset p depth #k\nset var_k lengthValue 0",
      "With the lengths set here, p has no depth",
    ],
    [
      "#k = 5\nchange s\n  circle c #k,0 d 1 x4 around 0,0\n#k = 0",
      "all circles of c would be in one place",
    ],
    ["#k = 5\nextrude q s #k\ndelete var_k\n#k = -2", "With the lengths set here, q has no depth"],
    ["set s c.width 8", "c has no width that can be set by itself"],
    ["set s r.diameter 8", "r has no diameter that can be set by itself"],
    ["extrude q s through", "q can only go through something with cut"],
    ["change s\n  circle c 1,1 d 2 x4 around 1,1", "all circles of c would be in one place"],
  ])("does not guess what %j could mean", (steps, why) => {
    expect(refusal(steps, drawn())).toContain(why);
  });

  it("draws nothing over that only has a name like the outline, or is held in a way of its own", () => {
    const [sketch, ...rest] = drawn();
    const circle = list(sketch!.entities).at(-1)!;
    const held = (entityId: string, parameterId: string, value: string) => ({
      btType: "BTMSketchConstraint-2",
      entityId,
      constraintType: "DIAMETER",
      parameters: [
        { btType: "BTMParameterString-149", parameterId, value },
        { btType: "BTMParameterQuantity-147", parameterId: "length", expression: "8 mm" },
      ],
    });
    const withThese = (
      entities: ReadonlyArray<JsonObject>,
      constraints: ReadonlyArray<JsonObject>,
    ) => [decode({ ...sketch, entities: [...entities], constraints: [...constraints] }), ...rest];
    const two = ["a.x", "a.y"].map((entityId) => ({ ...circle, entityId }));
    expect(refusal("change s\n  circle a 2,2 d 5", withThese(two, []))).toContain(
      "has no outline a",
    );
    for (const field of ["localEntity1", "localFirst", "anything"])
      expect(
        refusal("change s\n  circle c 1,2 d 3", withThese([circle], [held("mine", field, "c")])),
      ).toContain("mine = 8 mm");
    const other = { ...circle, entityId: "z" };
    expect(
      refusal(
        "change s\n  circle c 1,2 d 3",
        withThese([circle, other], [held("c.dimension", "localFirst", "z")]),
      ),
    ).toContain("c.dimension is called like c but holds something else");
    expect(
      refusal("sketch t on Top\n  circle c 0,0 d 1\n  circle c 1,2 d 3", withThese([circle], [])),
    ).toContain("already has c");
  });

  it("leaves alone what is not wholly an outline of its own", () => {
    const [sketch] = drawn();
    const circle = list(sketch!.entities).at(-1)!;
    const only = (...entities: ReadonlyArray<JsonObject>) => [
      decode({ ...sketch, entities: [...entities], constraints: [] }),
    ];
    const isNone = "c is not as a step draws it, so use edits";
    const guide = { ...circle, isConstruction: true };
    for (const step of ["set s c.diameter 8", "change s\n  circle c 5,5 d 6"]) {
      expect(refusal(step, only(guide))).toContain(isNone);
      expect(refusal(step, only(circle, { ...circle, entityId: "c.1" }))).toContain(isNone);
    }
    // Construction geometry with a name like a rectangle's middle.
    expect(refusal("set s c.diameter 8", only({ ...guide, entityId: "c.middle" }))).toContain(
      isNone,
    );
    // Whose place or size the drawing decides, or that is only shown.
    const [held] = after("sketch s on Top\n  circle c -10,5 d 4");
    const without = (key: string, more: ReadonlyArray<JsonObject> = []) =>
      decode({
        ...held,
        constraints: list(held!.constraints).map((one) => ({
          ...one,
          parameters: [
            ...list(one.parameters).filter(({ parameterId }) => parameterId !== key),
            ...more,
          ],
        })),
      });
    const driven = { btType: "BTMParameterBoolean-144", parameterId: "driven", value: true };
    expect(refusal("set s c.diameter 6", [without("alignment")])).toContain(isNone);
    expect(refusal("set s c.x 6", [without("", [driven])])).toContain(isNone);
    // What Onshape adds of its own says nothing else.
    const label = {
      btType: "BTMParameterQuantity-147",
      parameterId: "labelRatio",
      expression: "0.5",
    };
    expect(edits("set s c.x 6", [without("", [label, { ...driven, value: false }])])).toHaveLength(
      1,
    );
    // One of six circles that somebody took away.
    const [six] = after("sketch s on Top\n  circle c 9,0 d 2 x6 around 0,0");
    const five = decode({ ...six, entities: list(six!.entities).slice(1) });
    expect(refusal("set s c.diameter 3", [five])).toContain(isNone);
  });

  it("puts a new variable ahead of what uses it, and behind what it uses", () => {
    const before = [...edits("#a = 7"), ...edits("sketch s on Top\n  rect r 0,0 60 x 40")].flatMap(
      (one) => (one.action === "add" ? [decode(one.feature)] : []),
    );
    const [b, c, sketch] = edits("#b = #a + 1\n#c = 3\nchange s\n  rect r 0,0 #b x #c", before);
    expect(b).toMatchObject({ action: "add", afterFeatureId: "var_a" });
    expect(c).toMatchObject({ action: "add", afterFeatureId: "var_b" });
    expect(sketch).toMatchObject({ action: "replace", featureId: "s" });
    const [first] = edits("#b = 1", before.slice(1));
    expect(first).toMatchObject({ action: "add", afterFeatureId: "Origin" });
    // One that is there already, but only further down, does not count here.
    const late = [...before.slice(1), before[0]!];
    expect(refusal("change s\n  rect r 0,0 #a x 5", late)).toContain(
      "no length #a before this step",
    );
    expect(refusal("delete var_a\nsketch t on Top\n  rect r 0,0 #a x 5", before)).toContain(
      "no length #a",
    );
  });

  it("says how to move an outline that has no place of its own yet", () => {
    const [sketch, ...rest] = drawn();
    const before = [decode({ ...sketch, constraints: [] }), ...rest];
    expect(refusal("set s r.x 20", before)).toContain("r is not as a step draws it, so use edits");
    // A lone circle has one middle, so it can go where it is told.
    const [moved] = edits("set s c.x 20", before);
    expect(moved?.action === "replace" && sizes(moved.feature)).toEqual([
      "c.diameter = 5 mm",
      "c.x = 20 mm",
      "c.y = 10 mm",
    ]);
    expect(refusal("set p width 20", before)).toContain("p has no size width. It has depth");
  });
});

describe("the shape that comes out", async () => {
  const engine = await FeatureScriptRuntime.withGeometry();
  /** The volume and the center of mass of all solids, in mm, or why it did not come to that. */
  const solid = (features: ReadonlyArray<OnshapeFeature>) => {
    const run = engine.partStudio().rebuild({ features } as unknown as FeatureListJson);
    const bad = run.features.filter(({ status }) => status !== "OK" && status !== "INFO");
    if (!run.complete || bad.length > 0 || !run.oc)
      return bad.map(({ featureId, message }) => `${featureId}: ${message}`);
    const { oc } = run;
    let [volume, x, y, z] = [0, 0, 0, 0];
    for (const one of run.geometry?.entities.values() ?? []) {
      if (one.type !== "BODY" || one.bodyType !== "SOLID" || !one.shape) continue;
      const properties = new oc.GProp_GProps();
      oc.BRepGProp.VolumeProperties(one.shape, properties, false, false, false);
      const [mass, center] = [properties.Mass(), properties.CentreOfMass()];
      volume += mass;
      x += mass * center.X();
      y += mass * center.Y();
      z += mass * center.Z();
    }
    return [volume * 1e9, ...[x, y, z].map((one) => (one / volume) * 1e3)].map(
      (one) => Math.round(one * 1e3) / 1e3 + 0,
    );
  };

  /** Each number of the drawing a little off. Only what is wholly defined goes back to where it was. */
  const nudged = (features: ReadonlyArray<OnshapeFeature>) => {
    let at = 0;
    const nudge = (value: unknown) =>
      typeof value === "number" ? value + 2e-4 * Math.sin(++at * 1.7) : value;
    return features.map((one) =>
      one.featureType !== "newSketch"
        ? one
        : decode({
            ...one,
            entities: list(one.entities).map((entity) => ({
              ...entity,
              geometry: Object.fromEntries(
                Object.entries(isObject(entity.geometry) ? entity.geometry : {}).map(
                  ([key, value]) =>
                    /^(pnt|xCenter|yCenter|radius)/.test(key) ? [key, nudge(value)] : [key, value],
                ),
              ),
            })),
          }),
    );
  };
  it.each([
    "rect r 5,-10 60 x #w",
    "rect r center #w / 2,0 #w x #h",
    "circle c 10,20 d 8",
    "circle c 30,0 d 8 x6 around 0,0",
    "circle c #w,#h d 8 x5 around 3,#h / 2",
    "poly p 0,0 40,0 40,10 0,30",
    "poly p -10,-10 30,0 5,25",
    "poly p 0,0 #w,0 #w,#h #w - 5,#h #w - 5,5 5,5 5,#h 0,#h",
    "slot g 10,10 50,10 w 8",
    "slot g 0,0 0,#w w #h / 2",
    "slot g 10,-10 50,40 w 8",
  ])("is held by its constraints alone: %s", (outline) => {
    for (const face of ["Top", "Front", "Right"]) {
      const features = after(`#w = 40\n#h = 20\nsketch s on ${face}\n  ${outline}\nextrude p s 6`);
      expect(solid(features)[0]).toBeGreaterThan(0);
      expect(solid(nudged(features))).toEqual(solid(features));
    }
  });

  it("would notice an outline that lacks one constraint", () => {
    const [sketch, ...rest] = after("sketch s on Top\n  rect r 5,-10 60 x 40\nextrude p s 6");
    for (const [at] of list(sketch!.constraints).entries()) {
      const loose = decode({ ...sketch, constraints: list(sketch!.constraints).toSpliced(at, 1) });
      expect(solid(nudged([loose, ...rest]))).not.toEqual(solid([sketch!, ...rest]));
    }
  });

  /** A part after a step, and the same part drawn like that from the start. */
  it.each([
    ["circle c -10,5 d 4", "set s c.x 20", "circle c 20,5 d 4"],
    ["circle c 10,5 d 4", "set s c.x -20", "circle c -20,5 d 4"],
    ["circle c 0,5 d 4", "set s c.x 12", "circle c 12,5 d 4"],
    ["circle c 10,5 d 4", "set s c.y 0", "circle c 10,0 d 4"],
    ["circle c 10,0 d 4 x4 around 0,0", "set s c.diameter 8", "circle c 10,0 d 8 x4 around 0,0"],
    ["rect r center 0,0 10 x 20", "set s r.width 30", "rect r center 0,0 30 x 20"],
    ["rect r center 4,-3 10 x 20", "set s r.x -9", "rect r center -9,-3 10 x 20"],
    ["rect r 4,-3 10 x 20", "set s r.width 30", "rect r 4,-3 30 x 20"],
    ["rect r 4,-3 10 x 20", "set s r.y 7", "rect r 4,7 10 x 20"],
    ["rect r center #w,0 10 x 20", "set s r.height 6", "rect r center #w,0 10 x 6"],
    ["slot g 5,5 30,9 w 6", "set s g.width 9", "slot g 5,5 30,9 w 9"],
    ["circle c #w / 2 - 30,0 d 4", "#w = 80", "circle c 10,0 d 4"],
    ["rect r center #w,0 10 x 20", "set s r.width 30", "rect r center #w,0 30 x 20"],
    ["rect r center 0,0 #w x 20", "set s r.width 30", "rect r center 0,0 30 x 20"],
    ["poly p 0,0 #w,0 #w - 5,30", "#w = 80", "poly p 0,0 80,0 75,30"],
  ])("%s, then %s", (outline, step, now) => {
    const steps = (one: string) => `#w = 70\nsketch s on Top\n  ${one}\nextrude p s 6`;
    expect(solid(after(step, after(steps(outline))))).toEqual(solid(after(steps(now))));
  });

  it.each([
    ["circle c 10,0 d 4 x4 around 0,0", "set s c.x 8", "Draw it anew instead: change s"],
    ["poly p 0,0 40,0 40,10 0,30", "set s p.x2 8", "Draw it anew instead: change s"],
    ["slot g 5,5 30,9 w 6", "set s g.x 8", "Draw it anew instead: change s"],
  ])("%s refuses %s", (outline, step, why) => {
    const before = after(`#w = 70\nsketch s on Top\n  ${outline}`);
    expect(refusal(step, before, new Map())).toContain(why);
  });

  /** Far enough that ends change places, or something gets to the other side of the origin. */
  it.each([
    ["slot g #w,0 40,0 w 4", 5, 80],
    ["slot g #w,10 40,-10 w 4", 80, 5],
    ["slot g 0,0 #w - 20,20 w 6", 50, 5],
    ["rect r center 10,0 #w x 20", 10, 40],
    ["rect r center #w - 30,#w / 3 #w x 20", 60, 6],
    ["rect r #w - 30,-5 20 x #w", 60, 6],
    ["circle c #w - 30,30 - #w d #w / 4", 60, 6],
    ["circle c #w - 30,4 d 3 x5 around 0,#w / 6", 60, 6],
    ["poly p #w - 30,0 #w + 10,0 #w,-#w / 2", 60, 6],
  ])("%s is the same from %d to %d as drawn there at once", (outline, was, now) => {
    const steps = (w: number) => `#w = ${w}\nsketch s on Front\n  ${outline}\nextrude p s 6`;
    const [there, back] = [steps(now), steps(was)].map((one) => solid(after(one)));
    expect(there![0]).toBeGreaterThan(0);
    expect(solid(after(`#w = ${now}`, after(steps(was))))).toEqual(there);
    expect(solid(after(`#w = ${was}`, after(`#w = ${now}`, after(steps(was)))))).toEqual(back);
    // In one call, and as the last thing in it.
    expect(solid(after(`${steps(was)}\n#w = ${now}`))).toEqual(there);
  });

  it("leaves alone what was broken before, or has nothing to do with the call", () => {
    const sketch = "sketch s on Top\n  rect r 0,0 #w x 20";
    const before = after(
      `#w = 10\n#k = 1\n${sketch}\nextrude p s 5\nsketch t on Top\n  circle c 50,0 d 3`,
    );
    // As a person can leave it in the panel.
    const broken = before.map((one) =>
      one.featureId === "var_w"
        ? decode({
            ...one,
            parameters: list(one.parameters).map((parameter) =>
              parameter.parameterId === "lengthValue"
                ? { ...parameter, expression: "-5 mm" }
                : parameter,
            ),
          })
        : one,
    );
    for (const step of ["set t c.diameter 4", "#k = 2"])
      expect(edits(step, broken, new Map())).toHaveLength(1);
  });

  /** A size as a person sets it in the panel. */
  const inPanel = (
    features: ReadonlyArray<OnshapeFeature>,
    of: string,
    parameterId: string,
    expression: string,
  ) => {
    const withSize = (holder: JsonObject) => ({
      ...holder,
      parameters: list(holder.parameters).map((one) =>
        one.parameterId === parameterId ? { ...one, expression } : one,
      ),
    });
    return features.map((one) =>
      one.featureId === of
        ? decode(withSize(one))
        : decode({
            ...one,
            ...(one.constraints !== undefined && {
              constraints: list(one.constraints).map((held) =>
                held.entityId === of ? withSize(held) : held,
              ),
            }),
          }),
    );
  };

  it("mends an outline that had no size, once it has one again", () => {
    const steps = (w: number) =>
      `#w = ${w}\nsketch s on Top\n  slot g #w,0 10,0 w 2\nextrude p s 5`;
    const broken = inPanel(after(steps(20)), "var_w", "lengthValue", "10 mm");
    expect(solid(after("#w = 5", broken))).toEqual(solid(after(steps(5))));
  });

  it("lets a size of 0 be mended, and does not hold up anything else for it", () => {
    const steps = "sketch s on Top\n  circle c 10,5 d 4\n  slot g 0,30 20,30 w 4\nextrude p s 5";
    const flat = inPanel(after(steps), "c.diameter", "length", "0 mm");
    expect(solid(after("set s c.diameter 4", flat))).toEqual(solid(after(steps)));
    expect(edits("#k = 2", flat, new Map())).toHaveLength(1);
    expect(edits("#k = 2\nset s g.width 6", flat, new Map())).toHaveLength(2);
    const together = inPanel(after(steps), "g.x", "length", "0 mm");
    expect(edits("#k = 2", together, new Map())).toHaveLength(1);
  });

  it.each([1370, 169_135.8011, 999_999])("can end a slot at %d", (end) => {
    const steps = `#w = 10\nsketch s on Top\n  slot g #w,0 ${end},0 w 2\nextrude p s 5`;
    expect(edits(steps, [], new Map())).toHaveLength(3);
    expect(edits("#w = 12", after(steps), new Map())).toHaveLength(1);
    expect(refusal(`#w = ${end}`, after(steps), new Map())).toContain(
      "both ends of g are the same",
    );
  });

  it("still knows a pattern in which somebody changed one circle", () => {
    const steps = "#k = 10\nsketch s on Top\n  circle c #k,0 d 4 x4 around 0,0\nextrude p s 5";
    const changed = inPanel(after(steps), "c.diameter2", "length", "6 mm");
    expect(refusal("#k = 0", changed, new Map())).toContain(
      "all circles of c would be in one place",
    );
    expect(refusal("set s c.diameter 5", changed, new Map())).toContain("Draw it anew instead");
    expect(solid(after("#k = 20", changed))[0]).toBe(solid(changed)[0]);
  });

  it("puts a variable that is written again ahead of what still uses it", () => {
    const steps = "#w = 10\n#h = #w / 2\nsketch s on Top\n  rect r 0,0 #h x 20\nextrude p s 5";
    expect(solid(after(`${steps}\ndelete var_w\n#w = 20`))[0]).toBe(1000);
    expect(refusal(`${steps}\n#q = 1\ndelete var_w\n#w = #q`, [], new Map())).toContain(
      "#w uses something that comes after var_h, which uses #w",
    );
    // Words are no formulas.
    const [a, q] = after("#a = 2\n#q = 10");
    const text = {
      btType: "BTMParameterString-149",
      parameterId: "description",
      value: "Offset for #w",
    };
    const described = decode({ ...a, parameters: [...list(a!.parameters), text] });
    expect(edits("#w = #q / 2", [described, q!], new Map())).toHaveLength(1);
  });

  it("looks at what an outline is also while it has no size", () => {
    const before = after("#w = 4\nsketch s on Top\n  circle c 10,5 d #w");
    const guide = before.map((one) =>
      one.featureType === "newSketch"
        ? decode({
            ...one,
            entities: list(one.entities).map((each) => ({ ...each, isConstruction: true })),
          })
        : one,
    );
    expect(refusal("#w = 0\nset s c.diameter 6", guide, new Map())).toContain(
      "not as a step draws it",
    );
  });

  it("follows a variable that is deleted and written again", () => {
    const before = after("#w = 10\nsketch s on Top\n  slot g #w,0 6,0 w 2\nextrude p s 5");
    const now = after("#w = 3\nsketch s on Top\n  slot g #w,0 6,0 w 2\nextrude p s 5");
    expect(solid(after("delete var_w\n#w = 3", before))).toEqual(solid(now));
  });

  it("holds a rectangle at its middle, so that another width needs no new drawing", () => {
    const before = after("#w = 10\nsketch s on Top\n  rect r center 10,0 #w x 20\nextrude p s 5");
    expect(edits("#w = 40", before, new Map())).toHaveLength(1);
  });

  it("works out every length with the variables as they are there", () => {
    const [x] = [1].map(
      (at) =>
        solid(
          after(
            "#w = 10\n#half = #w / 2\n#w = 30\nsketch s on Top\n  circle c #half - 10,0 d 4\nextrude p s 6",
          ),
        )[at],
    );
    expect(x).toBe(5);
    const later = after(
      "set var_w lengthValue 50\nsketch t on Top\n  rect r 0,0 #w x 2\nextrude q t 1",
      after("#w = 10"),
    );
    expect(solid(later)[0]).toBe(100);
  });

  // The text for agents says so: a face is seen from outside, and every plane grows to one side.
  it.each([
    ["Top", "top", [30, 20, 12.5]],
    ["Top", "bottom", [30, -20, -2.5]],
    ["Front", "top", [30, -12.5, 20]],
    ["Front", "bottom", [-30, 2.5, 20]],
    ["Right", "top", [12.5, 30, 20]],
    ["Right", "bottom", [-2.5, -30, 20]],
  ])("puts 30,20 on the %s side's %s where the text says", (plane, face, middle) => {
    const plate = `sketch a on ${plane}\n  rect r center 0,0 100 x 60\nextrude p a 10`;
    const features = after(
      `${plate}\nsketch b on p.${face}\n  rect q center 30,20 4 x 4\nextrude pin b 5`,
    );
    const [all, bare] = [solid(features), solid(after(plate))].map((one) => one.map(Number));
    const [volume, plateVolume] = [all![0]!, bare![0]!];
    const pin = [1, 2, 3].map(
      (at) => (all![at]! * volume - bare![at]! * plateVolume) / (volume - plateVolume),
    );
    for (const [at, one] of middle.entries()) expect(Math.abs(pin[at]! - one)).toBeLessThan(1);
  });

  it("turns around the axis, whatever else has its name", () => {
    const [sketch] = after("sketch s on Top\n  rect r 0,4 10 x 5");
    const circle = list(after("sketch s on Top\n  circle c 40,20 d 4")[0]!.entities)[0]!;
    const named = decode({
      ...sketch,
      entities: [...list(sketch!.entities), { ...circle, entityId: "axisX" }],
    });
    const plain = after(
      "sketch s on Top\n  rect r 0,4 10 x 5\n  circle c 40,20 d 4\nrevolve p s around X",
    );
    expect(solid(after("revolve p s around X", [named]))).toEqual(solid(plain));
    // A line of that name that somebody holds somewhere else is another line.
    const steps = "sketch s on Top\n  rect r 0,4 10 x 5\nrevolve p s around X";
    const [drawnAxis] = after(steps);
    const entities = list(drawnAxis!.entities).map((one) =>
      one.entityId === "axisX" && isObject(one.geometry)
        ? { ...one, geometry: { ...one.geometry, pntY: 0.004 } }
        : one,
    );
    const constraints = list(drawnAxis!.constraints).map((one) =>
      one.entityId === "axisX.c1"
        ? {
            ...one,
            parameters: [
              { btType: "BTMParameterString-149", parameterId: "localFirst", value: "axisX.start" },
              { btType: "BTMParameterString-149", parameterId: "localSecond", value: "r.1.start" },
            ],
          }
        : one,
    );
    const moved = decode({ ...drawnAxis, entities, constraints });
    expect(solid(after("revolve p s around X", [moved]))).toEqual(solid(after(steps)));
  });
});
