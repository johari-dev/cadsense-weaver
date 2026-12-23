import { readFileSync } from "node:fs";

import type { CadDraftVersionSummary, CadOperation, OnshapeFeature } from "@t3tools/contracts";
import { OnshapeFeature as OnshapeFeatureSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  dependentsOf,
  draftOperations,
  draftStep,
  setSize,
  sizesOf,
  typedExpression,
  undoRedo,
  unknownVariable,
  variablesOf,
} from "./cadFeatures";

// Failures these guard against: changing one size damages the rest of the feature, or changes the
// wrong dimension; a stored input that Onshape ignores is offered as a size; a bare number loses its
// unit; undo goes back and forth or names the wrong step; restoring a version sends operations the
// server cannot run; a delete warns about nothing although a readable query, a compressed pick, a
// sketch region, a pattern or a variable refers to the feature.

const decodeFeatures = Schema.decodeUnknownSync(Schema.Array(OnshapeFeatureSchema));
const recorded = (name: string) =>
  decodeFeatures(
    JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")),
  );
const bracket = recorded("bracket-features");
const drawn = recorded("drawn-features");

const named = (features: ReadonlyArray<OnshapeFeature>, name: string) =>
  features.find((feature) => feature.name === name)!;
const replace = (features: ReadonlyArray<OnshapeFeature>, next: OnshapeFeature) =>
  features.map((feature) => (feature.featureId === next.featureId ? next : feature));
const sizes = (feature: OnshapeFeature) =>
  sizesOf(feature).sizes.map(({ key, expression }) => [key, expression]);
const names = (features: ReadonlyArray<OnshapeFeature>) => features.map(({ name }) => name);

/** What the server does with a draft update. */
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
    expect(typed(bore, "  ")).toEqual({ problem: "empty" });
    expect(typed(named(bracket, "Base"), "12")).toEqual({ problem: "needs-unit" });
    const count = sizesOf(named(bracket, "Drill pattern")).sizes[1]!;
    expect(typedExpression("3", { ...count, expression: "#holes" })).toEqual({ expression: "3" });
  });
});

describe("variables", () => {
  const draft = {
    baseFeatures: bracket,
    workingFeatures: bracket.slice(1),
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
  });
});

describe("versions", () => {
  const bore = named(bracket, "Bore");
  const placeholder = Schema.decodeSync(OnshapeFeatureSchema)({
    ...bore,
    featureId: "added-1",
    name: "Hole 4",
  });
  const second = Schema.decodeSync(OnshapeFeatureSchema)({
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

  it("finds undo and redo from the saved versions alone", () => {
    // Each letter is a feature list. Revisions count up from 1, oldest first.
    const after = (contents: string) =>
      undoRedo(
        [...contents]
          .map((contentId, index): CadDraftVersionSummary => ({
            revision: index + 1,
            author: "user",
            savedAt: "2026-12-23T00:00:00.000Z",
            contentId,
          }))
          .toReversed(),
      );
    expect(after("a")).toEqual({ undo: null, redo: null });
    expect(after("abc")).toEqual({ undo: 2, redo: null });
    expect(after("abcb")).toEqual({ undo: 1, redo: 3 });
    expect(after("abcba")).toEqual({ undo: null, redo: 2 });
    expect(after("abcbab")).toEqual({ undo: 1, redo: 3 });
    expect(after("abcbd")).toEqual({ undo: 2, redo: null });
    // Restoring an older version is a step of its own, so undo returns to where it was.
    expect(after("abca")).toEqual({ undo: 3, redo: null });
  });
});
