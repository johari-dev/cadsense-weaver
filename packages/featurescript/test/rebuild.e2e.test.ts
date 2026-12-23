import { describe, expect, it } from "vite-plus/test";
import {
  featureListModule,
  functionName,
  type FeatureJson,
  type FeatureListJson,
} from "../src/replay/FeatureList.ts";
import type { PartStudio, Rebuild, RebuildOptions } from "../src/replay/PartStudio.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import { tessellate } from "../src/geometry/Tessellate.ts";
import { amount, choice, circle, feature, flag, line, regionsOf, written } from "./featureJson.ts";
import { solidVolumes } from "./partStudio.ts";

/**
 * A plate with a boss, a bore and a pattern of holes, rebuilt after one change at a time. Every
 * rebuild must come out as one from nothing would, and run again only what the change can reach.
 *
 * Ways this goes wrong: a feature after the change is kept though the change reaches it (through a
 * variable, a pick, or a pattern that repeats a feature further down); one before it runs again;
 * a feature finds less of the earlier ones than in a run without a studio (a hole its sketch's plane);
 * running later features again finds what the last rebuild left of them (ids, statuses, variables);
 * a feature that was moved, deleted, suppressed or put back is mistaken for the one that was there;
 * a rename counts as a change; a stop, or an error nobody allowed, is built past, or its feature
 * leaves something behind; once it's fixed, what was kept is from before the fix; an allowed error
 * stays allowed; two Part Studios in one runtime get into each other's way; meshing what's built, or
 * running something in its context, changes the next rebuild.
 */

const runtime = await FeatureScriptRuntime.withGeometry();

const variable = (name: string, expression: string) =>
  feature(`V_${name}`, "assignVariable", [
    choice("mode", "VariableMode", "ASSIGNED"),
    choice("variableType", "VariableType", "LENGTH"),
    { btType: "BTMParameterString-149", parameterId: "name", value: name },
    amount("lengthValue", expression),
  ]);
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
const TOP = 'qCreatedBy(makeId("Top"), EntityType.FACE)';

/** A 60 x 40 plate, a boss on it, a hole drilled through its corner, and that hole three times. */
const thick = variable("thk", "10 mm");
const outline = sketchOn("Plate_1", TOP, [
  line("s1", [0, 0], [60, 0]),
  line("s2", [60, 0], [60, 40]),
  line("s3", [60, 40], [0, 40]),
  line("s4", [0, 40], [0, 0]),
]);
const plate = extrude("Plate_2", "Plate_1", "NEW", "#thk");
const round = sketchOn("Boss_1", 'qCapEntity(makeId("Plate_2"), CapType.END, EntityType.FACE)', [
  circle("boss", [30, 28], 8),
]);
const boss = extrude("Boss_2", "Boss_1", "ADD", "5 mm");
const dot = sketchOn("Hole_1", TOP, [circle("hole", [10, 10], 2)]);
const hole = extrude("Hole_2", "Hole_1", "REMOVE", "50 mm");
const row = feature("Row_1", "linearPattern", [
  choice("patternType", "PatternType", "FEATURE"),
  {
    btType: "BTMParameterFeatureList-1749",
    parameterId: "instanceFunction",
    featureIds: ["Hole_2"],
  },
  written("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
  amount("distance", "20 mm"),
  { ...amount("instanceCount", "3"), isInteger: true },
  flag("oppositeDirection", false),
  flag("isCentered", false),
  flag("hasSecondDir", false),
]);
/** A Hole feature's 4 mm hole on a sketch point, which it finds the sketch's plane for. */
const spot = feature("Spot_1", "newSketch", [written("sketchPlane", TOP)], {
  btType: "BTMSketch-151",
  entities: [
    { btType: "BTMSketchPoint-158", entityId: "spot", isConstruction: true, x: 0.045, y: 0.03 },
  ],
  constraints: [],
});
const drilled = feature("Drill_1", "hole", [
  flag("isV2", true),
  choice("holeVersion", "HoleVersion", "V3"),
  choice("unitsSystem", "UnitsSystem", "METRIC"),
  choice("styleV2", "HoleStyle", "SIMPLE"),
  choice("endStyleV2", "HoleEndStyleV2", "THROUGH"),
  choice("startStyle", "HoleStartStyle", "SKETCH"),
  flag("oppositeDirection", true),
  amount("holeDiameterV3", "4 mm"),
  written(
    "locations",
    'qBodyType(qCreatedBy(makeId("Spot_1"), EntityType.VERTEX), BodyType.POINT)',
  ),
  written("scope", 'qBodyType(qCreatedBy(makeId("Plate_2"), EntityType.BODY), BodyType.SOLID)'),
  {
    btType: "BTMParameterLookupTablePath-1419",
    parameterId: "isoHoleTableEx",
    value: { size: "4", holeType: "Drilled" },
  },
  amount("tappedDepthV3", "10 mm"),
]);
const all = [thick, outline, plate, round, boss, dot, hole, row, spot, drilled];
const volume = (thickness = 10, holeRadius = 2, holes = 3, bossHeight = 5, drills = 1) =>
  60 * 40 * thickness +
  Math.PI * 64 * bossHeight -
  (holes * holeRadius ** 2 + drills * 4) * Math.PI * thickness;

/** What a rebuild made, down to the ids later picks would go by. */
const shapeOf = ({ geometry }: Pick<Rebuild, "geometry">) =>
  [...geometry!.entities.values()].map(({ id, type, bodyType, createdBy, order }) =>
    [id, type, bodyType, createdBy.join("."), order].join(" "),
  );
const outcomes = ({ features }: Pick<Rebuild, "features">) =>
  features.map(({ featureId, status, message, statusEnum, fault, variables }) => ({
    featureId,
    status,
    message,
    statusEnum,
    fault: fault?.message,
    variables: [...variables.entries()].length,
  }));

let plainRuns = 0;
/** The same features run once, without a studio. */
function plainly(features: readonly FeatureJson[]): Pick<Rebuild, "geometry" | "features"> {
  const scope = runtime.load(
    "test/scope.fs",
    'FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n',
  );
  const list = featureListModule({ features }, (name) =>
    runtime.loader.lookup(scope, name).some((found) => found.kind === "enum"),
  );
  const module = runtime.load(`test/plain${plainRuns++}.fs`, list.source);
  const run = runtime.runFeatures(
    list.features.map(({ featureId }) => ({
      module,
      feature: functionName(featureId),
      id: featureId,
    })),
  );
  return {
    geometry: run.geometry,
    features: run.features.map((one, i) => ({ ...list.features[i]!, ...one })),
  };
}

/** Rebuilds `studio`, checks the result against one from nothing, and says which features ran. */
function rebuild(
  studio: PartStudio,
  features: readonly FeatureJson[],
  options: RebuildOptions = {},
) {
  const list: FeatureListJson = { features };
  const ran: string[] = [];
  const result = studio.rebuild(list, { ...options, onFeature: (_, id) => ran.push(id) });
  const fresh = runtime.partStudio().rebuild(list, options);
  expect(fresh.reused).toBe(0);
  expect(outcomes(result)).toEqual(outcomes(fresh));
  expect(shapeOf(result)).toEqual(shapeOf(fresh));
  const plain = plainly(features);
  // Without a studio, a run goes on after an error.
  if (fresh.complete || fresh.features.at(-1)!.fault)
    expect(shapeOf(fresh)).toEqual(shapeOf(plain));
  expect(outcomes(fresh)).toEqual(outcomes(plain).slice(0, fresh.features.length));
  const volumes = solidVolumes(result);
  solidVolumes(fresh).forEach((expected, i) => expect(volumes[i]).toBeCloseTo(expected, 6));
  expect(result.reused + ran.length).toBe(result.features.length);
  return { ...result, volumes, ran };
}
const replaced = (one: FeatureJson, features = all) =>
  features.map((old) => (old.featureId === one.featureId ? one : old));
const without = (gone: FeatureJson, features = all) => features.filter((one) => one !== gone);
const idsFrom = (first: FeatureJson, features = all) =>
  features.slice(features.indexOf(first)).map(({ featureId }) => featureId);

describe("rebuilding a Part Studio", () => {
  it("runs again from a changed size on, and nothing for a rename", () => {
    const studio = runtime.partStudio();
    const first = rebuild(studio, all);
    expect(first.complete).toBe(true);
    expect(first.volumes[0]).toBeCloseTo(volume(), 6);
    expect(first.ran).toEqual(idsFrom(thick));

    const wider = sketchOn("Hole_1", TOP, [circle("hole", [10, 10], 3)]);
    const second = rebuild(studio, replaced(wider));
    expect(second.ran).toEqual(idsFrom(dot));
    expect(second.volumes[0]).toBeCloseTo(volume(10, 3), 6);

    const renamed = replaced({ ...wider, name: "Another name" });
    const third = rebuild(studio, renamed);
    expect(third.ran).toEqual([]);
    expect(third.features[5]!.name).toBe("Another name");
    expect(third.volumes[0]).toBeCloseTo(volume(10, 3), 6);
  });

  it("runs again from a variable on, when what it drives comes later", () => {
    const studio = runtime.partStudio();
    rebuild(studio, all);
    const moved = [outline, thick, ...all.slice(2)];
    expect(rebuild(studio, moved).ran).toEqual(idsFrom(outline, moved));
    const thicker = variable("thk", "14 mm");
    const result = rebuild(studio, replaced(thicker, moved));
    expect(result.ran).toEqual(idsFrom(thick, moved));
    expect(result.volumes[0]).toBeCloseTo(volume(14), 6);
  });

  it("follows features that are added, deleted, suppressed, moved and put back", () => {
    const studio = runtime.partStudio();
    rebuild(studio, all);
    const deleted = rebuild(studio, without(row));
    expect(deleted.ran).toEqual(idsFrom(spot));
    expect(deleted.volumes[0]).toBeCloseTo(volume(10, 2, 1), 6);
    expect(rebuild(studio, all).ran).toEqual(idsFrom(row));

    const flat = rebuild(studio, replaced({ ...boss, suppressed: true }));
    expect(flat.ran).toEqual(idsFrom(dot));
    expect(flat.volumes[0]).toBeCloseTo(volume(10, 2, 3, 0), 6);

    const early = [thick, outline, plate, dot, hole, round, boss, row, spot, drilled];
    const result = rebuild(studio, early);
    expect(result.ran).toEqual(idsFrom(dot, early));
    expect(result.volumes[0]).toBeCloseTo(volume(), 6);
    expect(rebuild(studio, all).ran).toEqual(idsFrom(round));
  });

  it("runs a pattern again when it repeats a feature further down that changed", () => {
    const studio = runtime.partStudio();
    const ahead = [thick, outline, plate, dot, row, round, boss, hole];
    rebuild(studio, ahead);
    const shallow = extrude("Hole_2", "Hole_1", "REMOVE", "4 mm");
    // It ends there both times, as a pattern can't come before what it repeats.
    expect(rebuild(studio, replaced(shallow, ahead)).ran).toEqual(["Row_1"]);
  });

  it("ends at a stop or an error, keeps what's before it, and goes on once it's fixed", () => {
    const studio = runtime.partStudio();
    const stopped = sketchOn("Hole_1", 'qCreatedBy(makeId("Gone_1"), EntityType.FACE)', []);
    const first = rebuild(studio, replaced(stopped));
    expect(first.complete).toBe(false);
    expect(first.features).toHaveLength(6);
    expect(first.features[5]!.fault?.message).toMatch(/finds nothing/);
    expect(first.volumes[0]).toBeCloseTo(volume(10, 2, 0, 5, 0), 6);
    // Nothing changed, so it's still where it ended.
    const again = rebuild(studio, replaced(stopped));
    expect(again.ran).toEqual([]);
    expect(again.complete).toBe(false);
    expect(rebuild(studio, all).ran).toEqual(idsFrom(dot));

    // An extrude without a pick is an error, in Onshape too.
    const empty = {
      ...hole,
      parameters: hole.parameters.map((old) =>
        old.parameterId === "entities" ? { ...old, queries: [] } : old,
      ),
    };
    const missing = [thick, outline, plate, round, boss, dot, empty].concat(
      sketchOn("Last_1", TOP, [circle("last", [100, 0], 5)]),
      extrude("Last_2", "Last_1", "NEW", "1 mm"),
    );
    const error = rebuild(studio, missing);
    expect(error.complete).toBe(false);
    expect(error.features.at(-1)).toMatchObject({
      featureId: "Hole_2",
      status: "ERROR",
      fault: null,
    });
    const mayFail = new Set(["Hole_2"]);
    const past = rebuild(studio, missing, { mayFail });
    expect(past.complete).toBe(true);
    expect(past.ran).toEqual(["Hole_2", "Last_1", "Last_2"]);
    expect(past.volumes).toHaveLength(2);
    // No longer allowed: it ends there again.
    expect(rebuild(studio, missing).volumes).toHaveLength(1);
  });

  it("isn't changed by another Part Studio, by meshing, or by running in its context", () => {
    const [studio, other] = [runtime.partStudio(), runtime.partStudio()];
    const first = rebuild(studio, all);
    rebuild(other, replaced(variable("thk", "3 mm")));
    expect(tessellate(first.oc!, first.geometry!)).toHaveLength(1);
    runtime.callStd("geomOperations.fs", "opDeleteBodies", [
      first.context,
      runtime.callStd("context.fs", "makeId", ["Gone"]),
      runtime.evaluate(
        runtime.load(
          "test/delete.fs",
          'FeatureScript 3095;\nimport(path : "onshape/std/geometry.fs", version : "3095.0");\n',
        ),
        '{ "entities" : qAllModifiableSolidBodies() }',
      ),
    ]);
    const deeper = extrude("Boss_2", "Boss_1", "ADD", "7 mm");
    const result = rebuild(studio, replaced(deeper));
    expect(result.ran).toEqual(idsFrom(boss));
    expect(result.volumes[0]).toBeCloseTo(volume(10, 2, 3, 7), 6);
  });
});
