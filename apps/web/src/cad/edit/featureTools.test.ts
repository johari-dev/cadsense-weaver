import { OnshapeFeature as OnshapeFeatureSchema, OnshapeFeatureId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import type { CadEditPick } from "./cadEditing";
import { draftStep, sizesOf } from "./cadFeatures";
import {
  type FeatureTool,
  finishTool,
  moveHole,
  pickWithTool,
  positionText,
  startTool,
  unitOf,
  withSyncedName,
} from "./featureTools";
import recordedBracket from "./fixtures/bracket-features.json";

// Failures these guard against: an incomplete feature enters the draft, a hole lands beside the
// clicked spot, a pick is used after a new feature changed its id, a new name or id collides, a new feature is put
// before something it needs, or a hole's two features are named or undone as two steps.

const bracket = Schema.decodeSync(Schema.Array(OnshapeFeatureSchema))(recordedBracket);

const face = (point: CadEditPick["point"], normal: CadEditPick["normal"]): CadEditPick => ({
  kind: "face",
  id: "JXK",
  partId: "JHD",
  point,
  normal: normal ?? null,
});
const named = OnshapeFeatureId.make;
const edge = (id: string): CadEditPick => ({ kind: "edge", id, partId: "JHD", point: [0, 0, 0] });

const pick = (tool: FeatureTool, ...picks: ReadonlyArray<CadEditPick>) =>
  picks.reduce((current, next) => {
    const result = pickWithTool(current, next);
    if ("problem" in result) throw new Error(result.problem);
    return result;
  }, tool);
const draft = (workingFeatures = bracket) => ({
  baseFeatures: bracket,
  workingFeatures,
  variableTables: [],
  variableStudios: [],
  variableChanges: [],
});
const added = (tool: FeatureTool, features = bracket) => {
  const result = finishTool(tool, draft(features));
  if ("problem" in result) throw new Error(result.problem);
  return result.operations.map((operation) => {
    if (operation._tag !== "add-feature") throw new Error(operation._tag);
    return operation;
  });
};

const readQueries = Schema.decodeUnknownSync(
  Schema.Struct({
    parameters: Schema.Array(
      Schema.Struct({
        parameterId: Schema.String,
        queries: Schema.optional(
          Schema.Array(Schema.Struct({ queryString: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  }),
);

describe("feature tools", () => {
  it("names the first missing input and adds nothing until all are there", () => {
    const fillet = startTool("fillet", []);
    expect(finishTool(fillet, draft())).toEqual({ problem: "pick-edge" });
    // Worked out from the faces, an edge has no id that Onshape knows.
    expect(pickWithTool(fillet, edge(""))).toEqual({ problem: "edge-without-name" });
    const picked = pick(fillet, edge("a"));
    expect(finishTool(picked, draft())).toEqual({ problem: "size" });
    expect(finishTool({ ...picked, size: "3" }, draft())).toEqual({ problem: "size-unit" });
    expect(added({ ...picked, size: "3 mm" })).toHaveLength(1);

    const hole = { ...startTool("hole", []), size: "5 mm", through: false } as FeatureTool;
    expect(finishTool(hole, draft())).toEqual({ problem: "pick-flat-face" });
    const placed = pick(hole, face([0.02, 0.01, 0.012], [0, 0, 1]));
    expect(finishTool(placed, draft())).toEqual({ problem: "depth" });
  });

  it("starts from the last size of that kind and takes an edge out when clicked again", () => {
    const tool = pick(startTool("fillet", bracket), edge("a"), edge("b"), edge("a"));
    const [operation] = added(tool);
    expect(sizesOf(operation!.feature).sizes[0]!.expression).toBe("2 mm");
    expect(JSON.stringify(operation!.feature)).toContain('"deterministicIds":["b"]');
  });

  it("puts a hole's point where Onshape's sketch on that face has the clicked spot", () => {
    const place = (point: CadEditPick["point"], normal: CadEditPick["normal"]) => {
      const [sketch] = added(
        pick({ ...startTool("hole", bracket), size: "5 mm" }, face(point, normal)),
      );
      const text = JSON.stringify(sketch!.feature);
      expect(text).toContain(
        '"parameterId":"sketchPlane","queries":[{"btType":"BTMIndividualQuery-138","deterministicIds":["JXK"]}]',
      );
      return [/"x":([-\d.]+)/, /"y":([-\d.]+)/].map((part) => Number(part.exec(text)?.[1]));
    };
    const spot = [0.02, -0.01, 0.006] as const;
    // The x axes Onshape gave sketches facing each way, measured on a real document.
    expect(place(spot, [0, 0, 1])).toEqual([0.02, -0.01]);
    expect(place(spot, [0, 0, -1])).toEqual([0.02, 0.01]);
    expect(place(spot, [0, -1, 0])).toEqual([0.02, 0.006]);
    expect(place(spot, [0, 1, 0])).toEqual([-0.02, 0.006]);
    expect(place(spot, [1, 0, 0])).toEqual([-0.01, 0.006]);
    expect(place(spot, [-1, 0, 0])).toEqual([0.01, 0.006]);
  });

  it("adds what holds a picked id before any new feature that could change that id", () => {
    const hole = pick(startTool("hole", bracket), face([0, 0.01, 0.012], [0, 0, 1]));
    const fillet = pick(startTool("fillet", bracket), edge("a"));
    const after = [...bracket];
    for (const tool of [hole, fillet, hole]) {
      for (const { feature, afterFeatureId } of added(tool, after)) {
        after.splice(after.findIndex((f) => f.featureId === afterFeatureId) + 1, 0, feature);
      }
    }
    expect(after.slice(bracket.length).map(({ name }) => name)).toEqual([
      "Hole 2 point",
      "Hole 1 point",
      "Fillet 1",
      "Hole 1",
      "Hole 2",
    ]);
  });

  it("refuses faces it cannot place a hole on, and says which kind of face it needs", () => {
    const hole = startTool("hole", bracket);
    expect(pickWithTool(hole, face([0, 0, 0], [0, 0.6, 0.8]))).toEqual({ problem: "slanted-face" });
    expect(pickWithTool(hole, face([0, 0, 0], null))).toEqual({ problem: "pick-flat-face" });
    expect(pickWithTool(hole, edge("a"))).toEqual({ problem: "pick-flat-face" });
  });

  it("adds a hole as one named step at the end, with names and ids of its own", () => {
    const tool = pick(startTool("hole", bracket), face([0, 0.01, 0.012], [0, 0, 1]));
    const first = added(tool);
    expect(first.map(({ feature }) => feature.name)).toEqual(["Hole 1 point", "Hole 1"]);
    expect(first[0]!.afterFeatureId).toBe(bracket.at(-1)!.featureId);
    expect(first[1]!.afterFeatureId).toBe(first[0]!.feature.featureId);
    // The hole finds its point by the sketch's id, which Apply swaps for Onshape's.
    expect(JSON.stringify(first[1]!.feature)).toContain(
      `makeId(\\"${first[0]!.feature.featureId}\\")`,
    );
    const once = [...bracket, ...first.map(({ feature }) => feature)];
    expect(draftStep(bracket, once)).toEqual({ kind: "add", name: "Hole 1" });
    expect(draftStep(once, bracket)).toEqual({ kind: "delete", name: "Hole 1" });
    const second = added(tool, once);
    expect(second.map(({ feature }) => feature.name)).toEqual(["Hole 2 point", "Hole 2"]);
    expect(
      new Set([...once, ...second.map(({ feature }) => feature)].map((f) => f.featureId)).size,
    ).toBe(bracket.length + 4);
  });

  it("never saves a hole at the old spot while a typed position is unread", () => {
    const placed = pick(startTool("hole", bracket), face([0.02, 0.01, 0.012], [0, 0, 1]));
    if (placed.kind !== "hole") throw new Error(placed.kind);
    // As each key arrives: `1` is a position, `1/` is not one any more.
    const typed = ["1", "1/", "1/2", "1/2 in"].reduce<FeatureTool>(
      (tool, text) => (tool.kind === "hole" ? moveHole(tool, "x", text, "mm") : tool),
      placed,
    );
    expect(finishTool(typed, draft())).toEqual({ problem: "position" });
    if (typed.kind !== "hole") throw new Error(typed.kind);
    const fixed = moveHole(typed, "x", "12.5 mm", "in");
    expect(JSON.stringify(added(fixed)[0]!.feature)).toContain('"x":0.0125,"y":0.01');
  });

  it("does not read the end of a variable's name as a unit", () => {
    expect(
      ["#diam", "#pin", "#thk / 2", "#pin * 2 in", "0.25in", "(3/8) in", "4*cm", "#d2in"].map(
        unitOf,
      ),
    ).toEqual(["mm", "mm", "mm", "in", "in", "in", "cm", "mm"]);
    expect(positionText(0.0254, "in")).toBe("1 in");
  });

  it("refuses an extrude and another new feature on one face, but not two holes", () => {
    const top = face([0.02, 0.01, 0.012], [0, 0, 1]);
    const hole = pick(startTool("hole", bracket), top);
    const extrude = { ...pick(startTool("extrude", bracket), top), size: "5 mm" };
    const after = (tool: FeatureTool) => [...bracket, ...added(tool).map(({ feature }) => feature)];
    expect(finishTool(extrude, draft(after(hole)))).toEqual({ problem: "face-in-use" });
    expect(finishTool(hole, draft(after(extrude)))).toEqual({ problem: "face-in-use" });
    expect(finishTool(extrude, draft(after(extrude)))).toEqual({ problem: "face-in-use" });
    expect(added(hole, after(hole))).toHaveLength(2);
    // The extrude would take the face away from a fillet that was picked on it.
    const fillet = pick(startTool("fillet", bracket), top);
    expect(finishTool(extrude, draft(after(fillet)))).toEqual({ problem: "face-in-use" });
    expect(added(fillet, after(extrude))).toHaveLength(1);
  });

  it("puts a feature behind a new variable it uses, or names the problem", () => {
    const variable = { ...bracket[0]!, featureId: named("New1"), name: "#r" };
    const renamed = JSON.parse(
      JSON.stringify(variable).replace('"value":"width"', '"value":"r"'),
    ) as typeof variable;
    const fillet = { ...pick(startTool("fillet", bracket), edge("a")), size: "#r" };
    const [operation] = added(fillet, [...bracket, renamed]);
    expect(operation!.afterFeatureId).toBe("New1");
    const chamfer = { ...bracket.at(-1)!, featureId: named("New2") };
    expect(finishTool(fillet, draft([...bracket, chamfer, renamed]))).toEqual({
      problem: "variable-below",
    });
    // A configuration may define it, so this is a warning elsewhere.
    expect(added(fillet)).toHaveLength(1);
  });

  it("starts from the same kind of size, not from whichever comes first", () => {
    const through = {
      ...bracket.find(({ name }) => name === "Boss")!,
      parameters: [
        { parameterId: "endBound", value: "THROUGH_ALL" },
        { parameterId: "hasDraft", value: true },
        { btType: "BTMParameterQuantity-147", parameterId: "draftAngle", expression: "3 deg" },
      ],
    };
    expect(startTool("extrude", [...bracket, through]).size).toBe("");
  });

  it("writes a face of this computer's own shape by its name, after everything else", () => {
    const top = {
      ...face([0.02, 0.01, 0.012], [0, 0, 1]),
      named: {
        face: 'qCapEntity(makeId("Base"), CapType.END, EntityType.FACE)',
        part: 'qCreatedBy(makeId("Base"), EntityType.BODY)',
      },
    };
    // With an extrude in the draft that Onshape does not have, an id would go before it.
    const [unsynced] = added({
      ...pick(startTool("extrude", bracket), face([0, 0, 0.012], [0, 0, 1])),
      size: "5 mm",
    });
    const working = [...bracket, unsynced!.feature];
    const queries = (feature: (typeof bracket)[number]) =>
      Object.fromEntries(
        readQueries(feature).parameters.flatMap(({ parameterId, queries: [first] = [] }) =>
          first === undefined ? [] : [[parameterId, first.queryString]],
        ),
      );

    const [sketch, hole] = added(
      { ...pick(startTool("hole", bracket), top), size: "5 mm" } as FeatureTool,
      working,
    );
    expect(sketch!.afterFeatureId).toBe(unsynced!.feature.featureId);
    expect(hole!.afterFeatureId).toBe(sketch!.feature.featureId);
    expect(queries(sketch!.feature)).toEqual({ sketchPlane: `query=${top.named.face};` });
    expect(queries(hole!.feature)).toMatchObject({
      scope: `query=qBodyType(${top.named.part}, BodyType.SOLID);`,
    });

    const [push] = added({ ...pick(startTool("extrude", bracket), top), size: "3 mm" }, working);
    expect(push!.afterFeatureId).toBe(unsynced!.feature.featureId);
    expect(queries(push!.feature)).toEqual({
      entities: `query=${top.named.face};`,
      booleanScope: `query=${top.named.part};`,
    });
    // No id of this computer's shape is in any of them.
    expect(JSON.stringify([sketch, hole, push])).not.toMatch(/JXK|JHD/);
  });

  describe("on Onshape's shape", () => {
    const top = face([0.02, 0.01, 0.012], [0, 0, 1]);
    const name = {
      faceId: top.id,
      face: 'qCapEntity(makeId("Base"), CapType.END, EntityType.FACE)',
      part: 'qCreatedBy(makeId("Base"), EntityType.BODY)',
    };
    const built = { draftRevision: 4, syncedFaces: [name] };
    const unchanged = { revision: 4, operations: [], variableChanges: [] };
    const hole = { ...pick(startTool("hole", bracket), top), size: "5 mm" } as FeatureTool;
    const push = { ...pick(startTool("extrude", bracket), top), size: "3 mm" } as FeatureTool;

    it("names the face of a hole only while the draft is that very shape", () => {
      const saved = (
        ...[of, from]: [Partial<Parameters<typeof withSyncedName>[1]>, typeof built]
      ) => JSON.stringify(added(withSyncedName(hole, { ...unchanged, ...of }, from)));
      expect(saved({}, built)).toContain(JSON.stringify(`query=${name.face};`));
      expect(saved({}, built)).not.toMatch(/JXK|JHD/);

      const isLeft = (tool: FeatureTool, ...rest: [typeof unchanged | object, object | null]) =>
        expect(withSyncedName(tool, { ...unchanged, ...rest[0] }, rest[1] as typeof built)).toBe(
          tool,
        );
      const [operation] = added(hole);
      // Any change can leave another face there, or none.
      isLeft(hole, { operations: [operation] }, built);
      isLeft(hole, { variableChanges: [{ name: "thk" }] }, built);
      // The names are those of another draft, as before a sync.
      isLeft(hole, { revision: 5 }, built);
      // Nothing is built yet, this computer builds the part differently, or no other face is like it.
      isLeft(hole, {}, null);
      isLeft(hole, {}, { draftRevision: 4 });
      isLeft(hole, {}, { ...built, syncedFaces: [{ ...name, faceId: "JXO" }] });
      // A push takes along all that its name finds later, and a fillet's edges have none.
      isLeft(push, {}, built);
      isLeft(pick(startTool("fillet", bracket), edge(top.id)), {}, built);
    });

    it("notices that a new feature holds the same face by its name", () => {
      const withHole = [
        ...bracket,
        ...added(withSyncedName(hole, unchanged, built)).map(({ feature }) => feature),
      ];
      const inUse = { problem: "face-in-use" };
      expect(finishTool(push, draft(withHole), built.syncedFaces)).toEqual(inUse);
      // While the names are still to come, it could be that face.
      expect(finishTool(push, draft(withHole), null)).toEqual(inUse);
      // Holes share a face, and another face is free.
      expect(finishTool(hole, draft(withHole), built.syncedFaces)).toHaveProperty("operations");
      const others = [{ ...name, faceId: "JXO" }];
      expect(finishTool(push, draft(withHole), others)).toHaveProperty("operations");
      // Nothing new holds any face.
      expect(finishTool(push, draft(), null)).toHaveProperty("operations");
    });
  });
});
