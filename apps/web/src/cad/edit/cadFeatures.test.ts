import type { CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { OnshapeElementId, OnshapeFeature as OnshapeFeatureSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  dependentsOf,
  draftOperations,
  draftStep,
  isReadable,
  setSize,
  sizesOf,
  typedExpression,
  unknownVariable,
  type VariableSource,
  variablesOf,
} from "./cadFeatures";
import { evaluateSize } from "./evaluateSize";
import recordedBracket from "./fixtures/bracket-features.json";
import recordedDrawn from "./fixtures/drawn-features.json";

// Failures these guard against: a size edit damages other fields, a stored input that Onshape ignores
// is offered as a size, a step is misnamed, a restore sends operations the server cannot
// run, or a delete misses a feature that refers to it.

const decodeFeatures = Schema.decodeSync(Schema.Array(OnshapeFeatureSchema));
const decodeFeature = Schema.decodeSync(OnshapeFeatureSchema);
const bracket = decodeFeatures(recordedBracket);
const drawn = decodeFeatures(recordedDrawn);

const named = (features: ReadonlyArray<OnshapeFeature>, name: string) =>
  features.find((feature) => feature.name === name)!;
const replace = (features: ReadonlyArray<OnshapeFeature>, next: OnshapeFeature) =>
  features.map((feature) => (feature.featureId === next.featureId ? next : feature));
const sizes = (feature: OnshapeFeature) =>
  sizesOf(feature).sizes.map(({ key, expression }) => [key, expression]);
const names = (features: ReadonlyArray<OnshapeFeature>) => features.map(({ name }) => name);

/** What the server does with a draft update, written apart from the code under test. */
const run = (features: ReadonlyArray<OnshapeFeature>, operations: ReadonlyArray<CadOperation>) => {
  const next = [...features];
  const at = (id: string) => {
    const index = next.findIndex(({ featureId }) => featureId === id);
    if (index === -1) throw new Error(`No feature ${id}`);
    return index;
  };
  for (const operation of operations) {
    if (operation._tag === "delete-feature") next.splice(at(operation.featureId), 1);
    else if (operation._tag === "update-feature")
      next[at(operation.feature.featureId)] = operation.feature;
    else {
      const { afterFeatureId, feature } = operation;
      next.splice(afterFeatureId === null ? 0 : at(afterFeatureId) + 1, 0, feature);
    }
  }
  return next;
};

describe("sizes", () => {
  it("offers only the inputs a feature's own settings use", () => {
    expect(sizes(named(drawn, "Extrude 1"))).toEqual([["depth", "2.5 mm"]]);
    expect(named(drawn, "Full round").parameters).toContainEqual(
      expect.objectContaining({ parameterId: "radius", expression: "3 mm" }),
    );
    expect(sizes(named(drawn, "Full round"))).toEqual([]);
    expect(sizes(named(drawn, "Chamfer 1"))).toEqual([
      ["width", "5 mm"],
      ["angle", "10 deg"],
    ]);
    expect(sizes(named(drawn, "Hole 1"))).toEqual([
      ["holeDiameter", "5.3 mm"],
      ["holeDepth", "12.6 mm"],
      ["cBoreDiameter", "7.95 mm"],
      ["cBoreDepth", "2.65 mm"],
    ]);
    // Settings a feature no longer uses stay saved in it.
    const extrude = (values: Record<string, unknown>) =>
      sizes(
        decodeFeature({
          featureId: "e",
          featureType: "extrude",
          name: "Extrude",
          parameters: [
            ...Object.entries(values).map(([parameterId, value]) => ({
              parameterId,
              value: value as string,
            })),
            ...["depth", "offsetDistance", "draftAngle", "secondDirectionDepth"].map(
              (parameterId) => ({
                btType: "BTMParameterQuantity-147",
                parameterId,
                expression: "1 mm",
              }),
            ),
          ],
        }),
      ).map(([key]) => key);
    const stale = { hasOffset: true, hasDraft: true, symmetric: true, hasSecondDirection: true };
    expect(extrude({ ...stale, endBound: "BLIND", bodyType: "SURFACE" })).toEqual(["depth"]);
    expect(extrude({ ...stale, endBound: "UP_TO_NEXT", bodyType: "SOLID" })).toEqual([
      "offsetDistance",
      "draftAngle",
      "secondDirectionDepth",
    ]);
    expect(sizes(named(bracket, "Bore"))).toEqual([["holeDiameterV3", "8 mm"]]);
    expect(sizes(named(bracket, "Boss"))).toEqual([["depth", "#thk + 15 mm"]]);
  });

  it("changes one of several alike sketch dimensions and nothing else", () => {
    const sketch = named(drawn, "Sketch 1");
    const distances = sizesOf(sketch).sizes.filter(({ label }) => label === "distance");
    expect(distances.map(({ expression }) => expression)).toEqual(["8 mm", "10 mm"]);
    const changed = setSize(sketch, distances[1]!.key, "#width / 2");
    expect(JSON.stringify(changed)).toBe(
      JSON.stringify(sketch).replace('"expression":"10 mm"', '"expression":"#width / 2"'),
    );
  });

  it("gives a bare number the unit it replaces and keeps expressions as typed", () => {
    const typed = (feature: OnshapeFeature, text: string) =>
      typedExpression(text, sizesOf(feature).sizes[0]!);
    const bore = named(bracket, "Bore");
    expect(typed(bore, " 9.5 ")).toEqual({ expression: "9.5 mm" });
    expect(typed(bore, "#width / 10")).toEqual({ expression: "#width / 10" });
    expect(typed(bore, "0.25 in")).toEqual({ expression: "0.25 in" });
    expect(typed(bore, "3/8")).toEqual({ expression: "(3/8) mm" });
    expect(typed(bore, "10 + 2")).toEqual({ expression: "(10 + 2) mm" });
    expect(typed(bore, "2,5")).toEqual({ expression: "2.5 mm" });
    expect(typed(bore, "2,5 in")).toEqual({ expression: "2.5 in" });
    expect(typed(bore, "0,250")).toEqual({ expression: "0.250 mm" });
    // 1500 or 1.5? Only the user knows.
    expect(typed(bore, "1,500")).toEqual({ problem: "comma" });
    expect(typed(bore, "1,500 mm")).toEqual({ problem: "comma" });
    expect(typed(bore, "1e3/2")).toEqual({ expression: "(1e3/2) mm" });
    expect(typed(bore, "-(3/8)")).toEqual({ expression: "(-(3/8)) mm" });
    expect(typed(bore, "10*-(2)")).toEqual({ expression: "(10*-(2)) mm" });
    expect(typed(bore, "2^3")).toEqual({ expression: "(2^3) mm" });
    // A pattern that tries every way to split the digits would never finish this.
    const long = `${"100+".repeat(500)}100 mm x`;
    expect(typed(bore, long)).toEqual({ expression: long });
    // Unfinished text is left for Onshape to refuse, not made to look finished.
    expect(typed(bore, "3/")).toEqual({ expression: "3/" });
    expect(typed(bore, "(3/8")).toEqual({ expression: "(3/8" });
    expect(typed(bore, "max(1 mm, #thk)")).toEqual({ expression: "max(1 mm, #thk)" });
    const variable = (parameterId: string, expression: string) => ({
      key: parameterId,
      label: "value" as const,
      parameterId,
      expression,
    });
    expect(typedExpression("1.25", variable("anyValue", "0.25 in"))).toEqual({
      expression: "1.25 in",
    });
    expect(typedExpression("0.5", variable("anyValue", "3/8 in"))).toEqual({
      expression: "0.5 in",
    });
    expect(typedExpression("0.5", variable("anyValue", "(3/8) in"))).toEqual({
      expression: "0.5 in",
    });
    expect(typedExpression("7", variable("numberValue", "2*PI"))).toEqual({ expression: "7" });
    expect(typed(bore, "  ")).toEqual({ problem: "empty" });
    expect(typed(named(bracket, "Base"), "12")).toEqual({ problem: "needs-unit" });
    const count = sizesOf(named(bracket, "Drill pattern")).sizes[1]!;
    expect(typedExpression("3", { ...count, expression: "#holes" })).toEqual({ expression: "3" });
  });

  it("reads every recorded size, and doubts what Onshape would refuse", () => {
    const recorded = [...bracket, ...drawn].flatMap((feature) =>
      sizesOf(feature).sizes.map(({ expression }) => expression),
    );
    const more = [
      "9",
      "-9 mm",
      "9mm",
      ".5 in",
      "1e3 mm",
      "9*mm",
      "2 * (#a + 1 mm)",
      "#thk + 9 mm",
      "#größe + 1 mm",
      "sqrt(#a ^ 2 + #b ^ 2)",
      "max(1 mm, #a)",
      "2*PI",
      "#a / mm",
    ];
    expect([...recorded, ...more].filter((text) => !isReadable(text))).toEqual([]);
    const wrong = ["9 mm mm", "9 in mm", "9 mmm", "9 mm 9", "#thk mm mm", "9 9", "abc", "9 mm +"];
    expect([...wrong, "* 9", "(9 mm", "9 mm)", "9, 5", "", "#"].filter(isReadable)).toEqual([]);
  });
});

describe("variables", () => {
  const draft = {
    baseFeatures: bracket,
    workingFeatures: bracket.slice(1),
    variableStudios: [],
    variableChanges: [],
    variableTables: [
      {
        variables: [
          { name: "width", type: "LENGTH", expression: "80 mm", value: "0.08 meter" },
          { name: "wall", type: "LENGTH", expression: "3 mm", value: "0.003 meter" },
        ],
      },
    ],
  };

  it("lists the draft's own variables, then the ones defined elsewhere", () => {
    expect(
      variablesOf(draft).map(({ name, expression, featureId }) => [
        name,
        expression,
        featureId !== null,
      ]),
    ).toEqual([
      ["thk", "12 mm", true],
      ["wall", "3 mm", false],
    ]);
  });

  it("takes the value of one without an expression, unless a new size may reach it", () => {
    const SIZES = OnshapeElementId.make("a".repeat(24));
    const listed = (name: string, expression: string | null, value: string | null) => ({
      name,
      type: "LENGTH",
      expression,
      value,
    });
    const nested = {
      ...draft,
      workingFeatures: [],
      baseFeatures: [],
      variableStudios: [
        {
          elementId: SIZES,
          name: "Sizes",
          variables: [{ name: "wall", type: "LENGTH", expression: "3 mm", value: "0.003 meter" }],
        },
      ],
      variableTables: [
        {
          variableStudioReference: { referenceElementId: "b".repeat(24) },
          variables: [
            listed("wall", null, "0.003 meter"),
            listed("turn", null, "0.5235987755982988 radian"),
            listed("odd", null, null),
            listed("double", "#wall * 2", "0.006 meter"),
            // As a copy from an older version has it.
            listed("blank", " ", "0.007 meter"),
            listed("plain", "5 mm", "0.005 meter"),
            listed("half", "#plain / 2", "0.0025 meter"),
          ],
        },
      ],
    };
    const shown = (source: VariableSource) =>
      variablesOf(source).map(({ name, expression }) => `${name} ${expression}`);
    const known = (source: VariableSource) =>
      variablesOf(source).map(({ name, evaluated }) => `${name} ${evaluated}`);
    const list = [
      "wall 3 mm",
      "turn 30 deg",
      "odd –",
      "double #wall * 2",
      "blank 7 mm",
      "plain 5 mm",
      "half #plain / 2",
    ];
    expect(shown(nested)).toEqual(list);
    const certain = ["plain 0.005 meter", "half 0.0025 meter"];
    expect(known(nested)).toEqual([
      "wall 0.003 meter",
      "turn 0.5235987755982988 radian",
      "odd null",
      "double 0.006 meter",
      "blank 0.007 meter",
      ...certain,
    ]);
    const variableChanges = [{ elementId: SIZES, name: "wall", expression: "4 mm" }];
    // Onshape does not say what a row without an expression needs, so any of them may change.
    const edited = { ...nested, variableChanges };
    expect(known(edited)).toEqual([
      "wall null",
      "turn null",
      "odd null",
      "double null",
      "blank null",
      ...certain,
    ]);
    // The list goes on showing what was synced.
    expect(shown(edited)).toEqual(list);
  });

  it("does not calculate a fixed table's size with one of the same name from elsewhere", () => {
    const SIZES = OnshapeElementId.make("a".repeat(24));
    const width = { name: "width", type: "LENGTH", expression: "80 mm", value: "0.08 meter" };
    const source = {
      ...draft,
      workingFeatures: [],
      baseFeatures: [],
      variableStudios: [{ elementId: SIZES, name: "Sizes", variables: [width] }],
      variableTables: [
        { variableStudioReference: { referenceElementId: SIZES }, variables: [width] },
        {
          variableStudioReference: {
            referenceElementId: "b".repeat(24),
            referenceVersionId: "c".repeat(24),
          },
          variables: [
            { name: "thk", type: "LENGTH", expression: "#width * 0.15", value: "0.012 meter" },
          ],
        },
      ],
    };
    const lengthOf = (expression: string, from: VariableSource) =>
      evaluateSize(expression, from, 0, "length");
    expect(lengthOf("#thk", source)).toBeCloseTo(0.012);
    const variableChanges = [{ elementId: SIZES, name: "width", expression: "90 mm" }];
    expect(lengthOf("#thk", { ...source, variableChanges })).toBeCloseTo(0.012);
    expect(lengthOf("#width", { ...source, variableChanges })).toBeCloseTo(0.09);
  });

  it("calculates a shared size with its own table, whatever else the part has by that name", () => {
    const SIZES = OnshapeElementId.make("a".repeat(24));
    const row = (name: string, expression: string | null, value: string) => ({
      name,
      type: "LENGTH",
      expression,
      value,
    });
    const thk = { ...row("thk", "", "0.012 meter"), expression: "#width * 0.15" };
    const width = { ...row("width", "", "0.08 meter"), expression: "80 mm" };
    const source = {
      ...draft,
      workingFeatures: [],
      baseFeatures: [],
      variableStudios: [{ elementId: SIZES, name: "Sizes", variables: [width, thk] }],
      variableChanges: [{ elementId: SIZES, name: "width", expression: "90 mm" }],
    };
    const lengthOf = (name: string, expression: string | null) =>
      evaluateSize(
        `#${name}`,
        {
          ...source,
          variableTables: [
            { variableStudioReference: { referenceElementId: SIZES }, variables: [thk] },
            {
              variableStudioReference: {
                referenceElementId: "b".repeat(24),
                referenceVersionId: "c".repeat(24),
              },
              variables: [row("width", expression, "0.08 meter")],
            },
          ],
        },
        0,
        "length",
      );
    for (const expression of ["#stock", null, "80 mm"]) {
      expect(lengthOf("thk", expression)).toBeCloseTo(0.0135, 9);
      expect(lengthOf("width", expression)).toBeCloseTo(0.08, 9);
    }
  });

  it("names a variable that is deleted or defined further down", () => {
    const boss = named(bracket, "Boss").featureId;
    expect(unknownVariable(draft, boss, "#thk + #wall")).toBeNull();
    expect(unknownVariable(draft, boss, "#thk + #width")).toBe("width");
    expect(unknownVariable(draft, named(bracket, "#thk").featureId, "#thk * 2")).toBe("thk");
  });
});

describe("dependents", () => {
  it("follows readable and compressed picks, patterns and variables", async () => {
    const of = async (name: string) =>
      names((await dependentsOf(bracket, named(bracket, name).featureId)).dependents);
    expect(await of("Drill sketch")).toEqual(["Drill", "Drill pattern"]);
    // The root fillet names the boss only inside a zlib-compressed pick.
    expect(await of("Boss")).toEqual(["Bore point", "Bore", "Root fillet"]);
    expect(await of("#width")).toEqual([
      "Base sketch",
      "Base",
      "Bore",
      "Corner fillet",
      "Root fillet",
    ]);
    expect(await of("#thk")).toEqual(expect.arrayContaining(["Base", "Boss", "Drill"]));
    expect(await of("Root fillet")).toEqual([]);
  });

  it("reports picks it cannot read instead of calling them independent", async () => {
    const fillet = named(bracket, "Root fillet");
    const damaged: OnshapeFeature = {
      ...fillet,
      parameters: [
        {
          parameterId: "entities",
          queries: [
            { deterministicIds: ["JLB"], queryString: 'query=qCompressed(1.0,"&9$!!",id);' },
          ],
        },
      ],
    };
    const { dependents, unreadable } = await dependentsOf(
      replace(bracket, damaged),
      named(bracket, "Boss").featureId,
    );
    expect(names(dependents)).toEqual(["Bore point", "Bore"]);
    expect(names(unreadable)).toEqual(["Root fillet"]);
    // Sketches pick the Part Studio's own origin by id alone, which no delete can affect.
    const [sketch] = drawn;
    expect(JSON.stringify(sketch)).toContain('"deterministicIds":["IB"]');
    const base = { ...bracket[0]!, featureId: named(bracket, "Bore").featureId };
    expect((await dependentsOf([base, sketch!], base.featureId)).unreadable).toEqual([]);
  });
});

describe("versions", () => {
  const bore = named(bracket, "Bore");
  const placeholder = decodeFeature({
    ...bore,
    featureId: "added-1",
    name: "Hole 4",
  });
  const second = decodeFeature({
    ...bore,
    featureId: "added-2",
    name: "Hole 5",
  });

  it("turns any version into any other with operations the server can run", () => {
    const versions = [
      bracket,
      replace(bracket, setSize(bore, "holeDiameterV3", "9 mm")),
      bracket.filter(({ name }) => name !== "Drill pattern" && name !== "Bore"),
      [placeholder, ...bracket],
      [...bracket.slice(0, 4), placeholder, second, ...bracket.slice(4)],
      [...bracket.slice(0, 4), second, placeholder, ...bracket.slice(4, 9)],
      [],
    ];
    for (const from of versions) {
      for (const to of versions) expect(run(from, draftOperations(from, to))).toEqual(to);
    }
  });

  it("names what a step changed", () => {
    const step = (next: ReadonlyArray<OnshapeFeature>) => draftStep(bracket, next);
    const width = named(bracket, "#width");
    expect(step(bracket)).toEqual({ kind: "none" });
    expect(step(replace(bracket, setSize(bore, "holeDiameterV3", "9 mm")))).toMatchObject({
      kind: "size",
      name: "Bore",
      size: { label: "diameter", expression: "9 mm" },
    });
    expect(step(replace(bracket, setSize(width, "lengthValue", "90 mm")))).toEqual({
      kind: "variable",
      name: "width",
      expression: "90 mm",
    });
    expect(step(replace(bracket, { ...bore, suppressed: true }))).toEqual({
      kind: "suppress",
      name: "Bore",
    });
    expect(step(replace(bracket, { ...bore, name: "Shaft" }))).toEqual({
      kind: "rename",
      from: "Bore",
      to: "Shaft",
    });
    expect(step([...bracket, placeholder])).toEqual({ kind: "add", name: "Hole 4" });
    expect(step(bracket.slice(0, -1))).toEqual({ kind: "delete", name: "Root fillet" });
    expect(step(bracket.slice(0, -2))).toEqual({ kind: "several", count: 2 });
    // A size changed together with an input we do not show.
    const both = setSize({ ...bore, returnAfterSubfeatures: true }, "holeDiameterV3", "9 mm");
    expect(step(replace(bracket, both))).toEqual({ kind: "edit", name: "Bore" });
  });
});
