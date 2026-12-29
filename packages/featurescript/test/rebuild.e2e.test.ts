import { describe, expect, it } from "vite-plus/test";
import { functionName, type FeatureJson, type FeatureListJson } from "../src/replay/FeatureList.ts";
import type { PartStudio, Rebuild, RebuildOptions } from "../src/replay/PartStudio.ts";
import { FeatureScriptRuntime } from "../src/Runtime.ts";
import type { ModelContext } from "../src/runtime/ModelContext.ts";
import { keyOf, untag, type FsBuiltin } from "../src/runtime/Value.ts";
import type { Shape } from "../src/geometry/occt.ts";
import { tessellate } from "../src/geometry/Tessellate.ts";
import {
  amount,
  choice,
  circle,
  feature,
  flag,
  line,
  regionsOf,
  written,
  curve,
  from,
  made,
  picks,
} from "./featureJson.ts";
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
 * A feature that's gone again has changed the shape it was given, by a hair that makes a later
 * boolean come out differently; one that did nothing counts as done for the shape before it; two
 * features with one id leave the first one's old result; a rebuild forgets modules a caller loaded.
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

const { oc } = runtime.partStudio().rebuild({ features: [] });
/** How far off a face, edge or vertex may be, in micrometers: OpenCascade loosens what it changes. */
const looseness = (type: string, shape: Shape) => {
  const { BRep_Tool: tool, TopoDS: as } = oc!;
  const tolerance =
    type === "FACE"
      ? tool.Tolerance(as.Face(shape))
      : type === "EDGE"
        ? tool.Tolerance(as.Edge(shape))
        : type === "VERTEX"
          ? tool.Tolerance(as.Vertex(shape))
          : 0;
  return (tolerance * 1e6).toFixed(3);
};
/** What a rebuild made, down to the ids later picks would go by and how exact it is. */
const shapeOf = ({ geometry }: Pick<Rebuild, "geometry">) =>
  [...geometry!.entities.values()].map(({ id, type, bodyType, createdBy, order, shape }) =>
    [id, type, bodyType, createdBy.join("."), order, looseness(type, shape)].join(" "),
  );
const outcomes = ({ features }: Pick<Rebuild, "features">) =>
  features.map(({ featureId, status, message, statusEnum, fault, variables }) => ({
    featureId,
    status,
    message,
    statusEnum,
    fault: fault?.message,
    variables: variables.entries().map(([name, value]) => [name, keyOf(value)]),
  }));

let plainRuns = 0;
/** The same features run once, without a studio. */
function plainly(features: readonly FeatureJson[]): Pick<Rebuild, "geometry" | "features"> {
  const list = runtime.readFeatureList({ features });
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
  let firstRun: number | undefined;
  const result = studio.rebuild(list, {
    ...options,
    onFeature: (index, id) => {
      firstRun ??= index;
      ran.push(id);
    },
  });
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
  expect(result.reused).toBe(firstRun ?? result.features.length);
  return { ...result, volumes, ran };
}
const replaced = (one: FeatureJson, features = all) =>
  features.map((old) => (old.featureId === one.featureId ? one : old));
const without = (gone: FeatureJson, features = all) => features.filter((one) => one !== gone);
const idsFrom = (first: FeatureJson, features = all) =>
  features.slice(features.indexOf(first)).map(({ featureId }) => featureId);

/**
 * Ways this goes wrong: a feature that names what's missing is built without it; one that would set a
 * variable leaves the old value to those after it; something a feature got done before it stopped stays;
 * a rebuild that ends at the first stop takes over what one that goes on had built past it, or the
 * reverse; one says it's complete, or doesn't name everything that's missing.
 */
describe("leaving out what can't be built", () => {
  const custom = { ...boss, namespace: "d0123456789abcdef01234567::v1::m2" };
  const gone = (features: readonly FeatureJson[], studio = runtime.partStudio()) => {
    const list = { features };
    const ran: string[] = [];
    const result = studio.rebuild(list, { leaveOut: true, onFeature: (_, id) => ran.push(id) });
    const fresh = runtime.partStudio().rebuild(list, { leaveOut: true });
    expect(outcomes(result)).toEqual(outcomes(fresh));
    expect(shapeOf(result)).toEqual(shapeOf(fresh));
    expect(result.leftOut).toEqual(fresh.leftOut);
    expect(result.features.map(({ featureId }) => featureId)).toEqual(
      features.map(({ featureId }) => featureId),
    );
    expect(result.complete).toBe(result.leftOut.length === 0);
    return { ...result, volumes: solidVolumes(result), ran };
  };

  it("goes on past a feature it has no way to build, and builds the rest", () => {
    const result = gone(replaced(custom));
    expect(result.leftOut).toEqual(["Boss_2"]);
    expect(result.features[4]!.fault?.message).toMatch(/custom feature/);
    expect(result.volumes).toEqual([expect.closeTo(volume(10, 2, 3, 0), 6)]);
    expect(gone(all).leftOut).toEqual([]);
  });

  it("leaves out what names something that's missing, and what errors in Onshape too", () => {
    const top = 'qCapEntity(makeId("Boss_2"), CapType.END, EntityType.FACE)';
    const onBoss = sketchOn("Top_1", top, [circle("top", [30, 28], 3)]);
    const higher = extrude("Top_2", "Top_1", "ADD", "5 mm");
    const empty = {
      ...hole,
      featureId: "Empty_1",
      parameters: hole.parameters.map((old) =>
        old.parameterId === "entities" ? { ...old, queries: [] } : old,
      ),
    };
    const result = gone([...replaced(custom), onBoss, higher, empty]);
    expect(result.leftOut).toEqual(["Boss_2", "Top_1", "Top_2", "Empty_1"]);
    expect(result.volumes).toEqual([expect.closeTo(volume(10, 2, 3, 0), 6)]);
  });

  it("doesn't build on what a variable was before a feature that sets it was left out", () => {
    const again = { ...variable("thk", "3 widgets"), featureId: "V_again" };
    const result = gone([thick, outline, again, plate, round]);
    expect(result.leftOut).toEqual(["V_again", "Plate_2", "Boss_1"]);
    expect(result.volumes).toEqual([]);
    // One that names another variable leaves this one alone.
    const other = { ...variable("other", "3 widgets") };
    expect(gone([thick, outline, other, plate]).volumes).toEqual([expect.closeTo(60 * 40 * 10, 6)]);
  });

  it("forgets a variable that wasn't set, also after a rebuild that ended there", () => {
    const again = { ...variable("thk", "3 widgets"), featureId: "V_again" };
    const studio = runtime.partStudio();
    rebuild(studio, [thick, outline, again, plate]);
    expect(gone([thick, outline, again, plate], studio).leftOut).toEqual(["V_again", "Plate_2"]);
    // Someone's feature may set any it has the name of. Another name is another feature.
    const setter = (name: string) => ({
      ...variable(name, "1 mm"),
      featureId: "Setter",
      namespace: custom.namespace,
    });
    gone([thick, outline, setter("other"), plate], studio);
    expect(gone([thick, outline, setter("thk"), plate], studio).leftOut).toEqual([
      "Setter",
      "Plate_2",
    ]);
    // Also where the name is in a list of inputs.
    const listed = {
      ...setter("thk"),
      parameters: [
        {
          btType: "BTMParameterArray-2025",
          parameterId: "rows",
          items: [{ parameters: setter("thk").parameters }],
        },
      ],
    };
    expect(gone([thick, outline, listed, plate], studio).leftOut).toEqual(["Setter", "Plate_2"]);
    // What a variable is called by its description isn't one.
    const described = {
      ...variable("other", "3 widgets"),
      parameters: [
        ...variable("other", "3 widgets").parameters,
        { btType: "BTMParameterString-149", parameterId: "description", value: "thk" },
      ],
    };
    expect(gone([thick, outline, described, plate], studio).leftOut).toEqual(["V_other"]);
  });

  it("leaves out a pattern of features when one of them is", () => {
    const pattern = {
      ...row,
      parameters: row.parameters.map((one) =>
        one.parameterId === "instanceFunction" ? { ...one, featureIds: ["Hole_2", "Boss_2"] } : one,
      ),
    };
    const result = gone([...replaced(custom).slice(0, 7), pattern]);
    expect(result.leftOut).toEqual(["Boss_2", "Row_1"]);
    expect(result.volumes).toEqual([expect.closeTo(volume(10, 2, 1, 0, 0), 6)]);
  });

  it("keeps what's unchanged, and ends at the first stop again when it's told to", () => {
    const studio = runtime.partStudio();
    const features = replaced(custom);
    expect(gone(features, studio).ran).toEqual(idsFrom(thick));
    const wider = sketchOn("Hole_1", TOP, [circle("hole", [10, 10], 3)]);
    const second = gone(replaced(wider, features), studio);
    expect(second.ran).toEqual(idsFrom(dot));
    expect(second.volumes).toEqual([expect.closeTo(volume(10, 3, 3, 0), 6)]);
    const strict = rebuild(studio, replaced(wider, features));
    expect(strict.ran).toEqual([]);
    expect(strict.features.at(-1)!.featureId).toBe("Boss_2");
    expect(strict.leftOut).toEqual([]);
    expect(gone(replaced(wider, features), studio).ran).toEqual(idsFrom(dot));
    expect(rebuild(studio, all).ran).toEqual(idsFrom(boss));
  });
});

/**
 * After an earlier edit, rebuilding everything loses the independent parts. Keeping them by id or
 * by feature text alone misses a moved sketch, a different tool or depth, or a new pattern spacing.
 * Reusing a whole old state also brings back the first part's old shape or loses pick history.
 */
describe("independent solids after an edit", () => {
  const studioParts = (height: string, radius = 2, spacing = "100 mm") => [
    variable("height", height),
    sketchOn("Pin_1", TOP, [circle("pin", [-30, 0], 5)]),
    extrude("Pin_2", "Pin_1", "NEW", "#height"),
    outline,
    extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
    sketchOn("Tool_1", TOP, [circle("tool", [10, 10], radius)]),
    extrude("Tool_2", "Tool_1", "NEW", "20 mm"),
    feature("Cut", "booleanBodies", [
      choice("operationType", "BooleanOperationType", "SUBTRACTION"),
      written("tools", 'qCreatedBy(makeId("Tool_2"), EntityType.BODY)'),
      written("targets", 'qCreatedBy(makeId("Plate_2"), EntityType.BODY)'),
      flag("keepTools", false),
    ]),
    feature("Round", "fillet", [
      written("entities", 'qNonCapEntity(makeId("Plate_2"), EntityType.EDGE)'),
      amount("radius", "1 mm"),
    ]),
    feature("Copies", "linearPattern", [
      choice("patternType", "PatternType", "PART"),
      choice("operationType", "NewBodyOperationType", "NEW"),
      written("entities", 'qCreatedBy(makeId("Plate_2"), EntityType.BODY)'),
      written("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      amount("distance", spacing),
      { ...amount("instanceCount", "2"), isInteger: true },
      flag("oppositeDirection", false),
      flag("isCentered", false),
      flag("hasSecondDir", false),
    ]),
  ];

  // A rollback shifts later IDs into the old pin's range. Replaying old IDs or orders breaks
  // picks and history. Refusing every shifted operation rebuilds the independent plate, while
  // ignoring even one changed input keeps its old hole. Check both directions and another edit.
  it("keeps independent shapes under new ids after an earlier extrusion is left out", () => {
    const studio = runtime.partStudio();
    const build = (missing: boolean, radius = 2) => {
      const features = studioParts("5 mm", radius);
      if (missing)
        features[2] = { ...features[2]!, namespace: "d0123456789abcdef01234567::v1::m2" };
      const result = studio.rebuild({ features }, { leaveOut: true });
      const fresh = runtime.partStudio().rebuild({ features }, { leaveOut: true });
      expect(result.leftOut).toEqual(missing ? ["Pin_2"] : []);
      expect(outcomes(result)).toEqual(outcomes(fresh));
      expect(shapeOf(result)).toEqual(shapeOf(fresh));
      const state = result.geometry!;
      for (const key of ["origins", "lineage", "continued"] as const)
        expect([...state[key]]).toEqual([...fresh.geometry![key]]);
      expect(tessellate(oc!, state)).toEqual(tessellate(oc!, fresh.geometry!));
      return [...state.entities.values()].find(
        (e) => e.type === "BODY" && e.createdBy[0] === "Plate_2",
      )!;
    };
    const first = build(false);
    const shifted = build(true);
    expect(shifted.id).not.toBe(first.id);
    expect(shifted.shape === first.shape).toBe(true);
    expect(build(false).shape === first.shape).toBe(true);
    expect(build(true, 3).shape === first.shape).toBe(false);
  });

  // A shared cutter can leave a wall on both targets. Changing one target
  // must keep the other cut, but the wall IDs and histories still depend on
  // both results. A different cutter must invalidate both, even with the same ID.
  it("reuses a shared cut only on targets with the same solid and tool", () => {
    const studio = runtime.partStudio();
    const build = (height: string, radius = 2) => {
      const features = [
        variable("height", height),
        sketchOn("Pin_1", TOP, [circle("pin", [10, 10], 5)]),
        extrude("Pin_2", "Pin_1", "NEW", "#height"),
        ...studioParts(height, radius).slice(3, 7),
        // The second cut needs the first one's unchanged plate as an input.
        sketchOn("Bore_1", TOP, [circle("bore", [14, 10], 0.5)]),
        extrude("Bore_2", "Bore_1", "NEW", "20 mm"),
        ...["Tool_2", "Bore_2"].map((tool) =>
          feature("Cut_" + tool, "booleanBodies", [
            choice("operationType", "BooleanOperationType", "SUBTRACTION"),
            written("tools", `qCreatedBy(makeId("${tool}"), EntityType.BODY)`),
            written(
              "targets",
              'qCreatedBy(makeId("Pin_2"), EntityType.BODY)',
              'qCreatedBy(makeId("Plate_2"), EntityType.BODY)',
            ),
            flag("keepTools", false),
          ]),
        ),
      ];
      const result = rebuild(studio, features);
      expect(result.complete).toBe(true);
      const fresh = runtime.partStudio().rebuild({ features });
      const state = result.geometry!;
      expect([...state.origins]).toEqual([...fresh.geometry!.origins]);
      expect([...state.lineage]).toEqual([...fresh.geometry!.lineage]);
      expect([...state.continued]).toEqual([...fresh.geometry!.continued]);
      expect(tessellate(oc!, state)).toEqual(tessellate(oc!, fresh.geometry!));
      const solids = [...state.entities.values()].filter(
        (e) => e.type === "BODY" && e.bodyType === "SOLID",
      );
      expect(solids).toHaveLength(2);
      const body = (maker: string) => solids.find((e) => e.createdBy[0] === maker)!.shape;
      const creators = (geometry: typeof state) =>
        [...geometry.entities.values()].map(({ id, createdBy, alsoCreatedBy, maybeCreatedBy }) => [
          id,
          createdBy,
          alsoCreatedBy,
          maybeCreatedBy,
        ]);
      expect(creators(state)).toEqual(creators(fresh.geometry!));
      const plateId = solids.find((e) => e.createdBy[0] === "Plate_2")!.id;
      const faces = [...state.entities.values()].filter(
        (e) => e.body === plateId && e.type === "FACE",
      );
      return { pin: body("Pin_2"), plate: body("Plate_2"), faces };
    };
    const first = build("5 mm");
    const taller = build("8 mm");
    expect(taller.pin.IsSame(first.pin)).toBe(false);
    expect(taller.plate.IsSame(first.plate)).toBe(true);
    // Retain the same oriented shapes for measurements, even with fresh entity metadata.
    expect(taller.faces.length).toBeGreaterThan(0);
    taller.faces.forEach((face, i) => expect(face.shape).toBe(first.faces[i]!.shape));
    const wider = build("8 mm", 3);
    expect(wider.pin.IsSame(taller.pin)).toBe(false);
    expect(wider.plate.IsSame(taller.plate)).toBe(false);
  });

  // A Variable Studio can add rows ahead of a part. Its model file includes transient ids.
  it("keeps the same geometry ids when unused variables are inserted", () => {
    const studio = runtime.partStudio();
    const first = rebuild(studio, [thick, outline, plate]);
    const next = rebuild(studio, [
      variable("extra", "2 mm"),
      thick,
      outline,
      variable("other", "3 mm"),
      plate,
    ]);
    expect(first.complete && next.complete).toBe(true);
    expect(shapeOf(next)).toEqual(shapeOf(first));
  });

  // Changing an earlier sketch's topology used to renumber all later entities. A stable range
  // must leave independent solids reusable while still rebuilding the changed sketch and pins.
  it("keeps the plate and its picks when the first sketch gains a second pin", () => {
    const studio = runtime.partStudio();
    const features = studioParts("5 mm");
    const first = rebuild(studio, features);
    const pins = sketchOn("Pin_1", TOP, [circle("pin", [-30, 0], 5), circle("other", [-50, 0], 3)]);
    const next = rebuild(studio, replaced(pins, features));
    expect(next.complete).toBe(true);
    expect(next.volumes).toHaveLength(4);
    const solids = (result: Rebuild, maker: string) =>
      [...result.geometry!.entities.values()].filter(
        (entity) =>
          entity.type === "BODY" && entity.bodyType === "SOLID" && entity.createdBy[0] === maker,
      );
    expect(solids(next, "Pin_2")).toHaveLength(2);
    const [plate] = solids(first, "Plate_2");
    expect(plate).toBeDefined();
    expect(solids(next, "Plate_2")[0] === plate).toBe(true);
    const pick = first.pick(plate!.id);
    expect(pick).toHaveProperty("query");
    expect(next.pick(plate!.id)).toEqual(pick);
    if ("query" in pick) expect(next.find(features.length, pick.query)).toEqual([plate!.id]);
  });

  // A table edit inserts a row before both solids. Indexing saved work by row loses the
  // independent plate. Trusting just the feature id would keep the old height of the pin.
  it("keeps independent geometry across inserted and removed variable rows", () => {
    const studio = runtime.partStudio();
    const parts = (height: string, extra = false) => {
      const result = rebuild(studio, [
        ...(extra ? [variable("raised", height)] : []),
        ...studioParts(extra ? "#raised" : height),
      ]);
      expect(result.complete).toBe(true);
      return [...result.geometry!.entities.values()].filter(
        (entity) => entity.type === "BODY" && entity.bodyType === "SOLID",
      );
    };
    const first = parts("5 mm");
    const raised = parts("8 mm", true);
    const lowered = parts("6 mm");
    expect(first).toHaveLength(3);
    for (const [before, after] of [
      [first, raised],
      [raised, lowered],
    ] as const) {
      expect(after[0] === before[0]).toBe(false);
      expect(after[1] === before[1]).toBe(true);
      expect(after[2] === before[2]).toBe(true);
    }
  });

  // The plate can keep all patterned hole walls after the pin moves. Reusing a
  // stale transform or seed would move the holes or break a pick on a copied edge.
  it("keeps a face pattern with its history until the seed or spacing changes", () => {
    const studio = runtime.partStudio();
    const build = (height: string, radius = 2, spacing = "20 mm") => {
      const features = [
        ...studioParts(height, radius).slice(0, -2),
        feature("Bores", "linearPattern", [
          choice("patternType", "PatternType", "FACE"),
          written(
            "faces",
            'qGeometry(qOwnedByBody(qCreatedBy(makeId("Plate_2"), EntityType.BODY), EntityType.FACE), GeometryType.CYLINDER)',
          ),
          written("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
          amount("distance", spacing),
          { ...amount("instanceCount", "3"), isInteger: true },
          flag("oppositeDirection", false),
          flag("isCentered", false),
          flag("hasSecondDir", false),
        ]),
      ];
      const result = rebuild(studio, features);
      expect(result.complete, JSON.stringify(outcomes(result).at(-1))).toBe(true);
      const fresh = runtime.partStudio().rebuild({ features });
      const state = result.geometry!;
      expect([...state.origins]).toEqual([...fresh.geometry!.origins]);
      expect([...state.lineage]).toEqual([...fresh.geometry!.lineage]);
      expect([...state.continued]).toEqual([...fresh.geometry!.continued]);
      expect(tessellate(oc!, state)).toEqual(tessellate(oc!, fresh.geometry!));
      const walls = result.find(features.length, 'qCreatedBy(makeId("Bores"), EntityType.FACE)');
      expect(walls).toHaveLength(2);
      return state.entities.get(walls![0]!)!;
    };
    const wall = build("5 mm");
    expect(build("8 mm") === wall).toBe(true);
    const moved = build("9 mm", 2, "15 mm");
    expect(moved === wall).toBe(false);
    expect(build("9 mm", 3, "15 mm") === moved).toBe(false);
  });

  // A depth edit asks for the same ring again. A change to the inner circle
  // keeps the sketch ID and region count, but needs a new boundary check.
  it("reuses only unchanged sketch boundaries when filtering out inner loops", () => {
    const studio = runtime.partStudio();
    const ring = extrude("Ring", "Profile", "NEW", "#height");
    const fuse = oc!.BRepAlgoAPI_Fuse;
    let calls = 0;
    oc!.BRepAlgoAPI_Fuse = new Proxy(fuse, {
      construct(target, args) {
        calls++;
        return Reflect.construct(target, args);
      },
    });
    const run = (height: number, radius: number) => {
      calls = 0;
      const result = studio.rebuild({
        features: [
          variable("height", height + " mm"),
          sketchOn("Profile", TOP, [circle("rim", [0, 0], 10), circle("bore", [0, 0], radius)]),
          {
            ...ring,
            parameters: ring.parameters.map((p) =>
              p.parameterId === "entities" ? regionsOf("Profile", true) : p,
            ),
          },
        ],
      });
      expect(result.complete).toBe(true);
      expect(solidVolumes(result)).toEqual([
        expect.closeTo(Math.PI * (100 - radius ** 2) * height, 6),
      ]);
      return calls;
    };
    try {
      expect(run(5, 2)).toBeGreaterThan(0);
      expect(run(8, 2)).toBe(0);
      expect(run(8, 3)).toBeGreaterThan(0);
    } finally {
      oc!.BRepAlgoAPI_Fuse = fuse;
    }
  });

  it("keeps only operations with the same resolved inputs, including after meshing", () => {
    const studio = runtime.partStudio();
    const build = (...args: Parameters<typeof studioParts>) => {
      const features = studioParts(...args);
      const result = rebuild(studio, features);
      expect(result.complete).toBe(true);
      const fresh = runtime.partStudio().rebuild({ features });
      const state = result.geometry!;
      expect([...state.origins]).toEqual([...fresh.geometry!.origins]);
      expect([...state.lineage]).toEqual([...fresh.geometry!.lineage]);
      expect([...state.continued]).toEqual([...fresh.geometry!.continued]);
      expect(tessellate(oc!, state)).toEqual(tessellate(oc!, fresh.geometry!));
      return [...state.entities.values()].filter(
        (entity) => entity.type === "BODY" && entity.bodyType === "SOLID",
      );
    };
    const [pin, block, copy] = build("5 mm");
    const taller = build("8 mm");
    expect(taller).toHaveLength(3);
    expect(taller[0] === pin).toBe(false);
    expect(taller[1] === block).toBe(true);
    expect(taller[2] === copy).toBe(true);
    const moved = build("9 mm", 2, "90 mm");
    expect(moved[1] === block).toBe(true);
    expect(moved[2] === copy).toBe(false);
    const bored = build("11 mm", 3, "90 mm");
    expect(bored[1] === block).toBe(false);
    expect(bored[2] === moved[2]).toBe(false);
  });

  // A move of two bodies can lose one edit, keep the old direction or forget the
  // moved faces. An untouched body should keep its identity through the move and copy.
  it("keeps each unchanged transformed body with its history and the copies made from it", () => {
    const studio = runtime.partStudio();
    const build = (height: string, backwards: boolean) => {
      const features = studioParts(height);
      features.splice(
        -1,
        0,
        feature("Move", "transform", [
          written(
            "entities",
            'qUnion([qCreatedBy(makeId("Pin_2"), EntityType.BODY), qCreatedBy(makeId("Plate_2"), EntityType.BODY)])',
          ),
          choice("transformType", "TransformType", "TRANSLATION_DISTANCE"),
          written("transformDirection", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
          amount("distance", "15 mm"),
          flag("oppositeDirection", backwards),
          flag("makeCopy", false),
        ]),
      );
      const result = rebuild(studio, features);
      expect(result.complete).toBe(true);
      const fresh = runtime.partStudio().rebuild({ features });
      const state = result.geometry!;
      expect([...state.origins]).toEqual([...fresh.geometry!.origins]);
      expect([...state.lineage]).toEqual([...fresh.geometry!.lineage]);
      expect([...state.continued]).toEqual([...fresh.geometry!.continued]);
      expect(tessellate(oc!, state)).toEqual(tessellate(oc!, fresh.geometry!));
      const model = (untag(result.context) as FsBuiltin<ModelContext>).native;
      const moved = (untag(fresh.context) as FsBuiltin<ModelContext>).native;
      const entities = [...state.entities.values()];
      expect(entities.map(({ id }) => model.wasMoved(id))).toEqual(
        entities.map(({ id }) => moved.wasMoved(id)),
      );
      return entities.filter((entity) => entity.type === "BODY" && entity.bodyType === "SOLID");
    };
    const before = build("5 mm", false);
    const taller = build("8 mm", false);
    expect(taller).toHaveLength(3);
    expect(taller[0] === before[0]).toBe(false);
    expect(taller[1] === before[1]).toBe(true);
    expect(taller[2] === before[2]).toBe(true);
    const reversed = build("9 mm", true);
    expect(reversed.every((body, index) => body !== taller[index])).toBe(true);
  });
});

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
    // Neither what's kept, nor what's built on it.
    expect(rebuild(studio, all).ran).toEqual([]);
    const added = [...all, sketchOn("Last_1", TOP, [circle("last", [100, 0], 5)])];
    expect(
      rebuild(studio, added.concat(extrude("Last_2", "Last_1", "NEW", "1 mm"))).volumes,
    ).toHaveLength(2);
    const deeper = extrude("Boss_2", "Boss_1", "ADD", "7 mm");
    const result = rebuild(studio, replaced(deeper));
    expect(result.ran).toEqual(idsFrom(boss));
    expect(result.volumes[0]).toBeCloseTo(volume(10, 2, 3, 7), 6);
  });

  /** A plane `offset` to the right of the origin. */
  const planeAt = (id: string, offset: string) =>
    feature(id, "cPlane", [
      written("entities", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      choice("cplaneType", "CPlaneType", "OFFSET"),
      amount("offset", offset),
      flag("oppositeDirection", false),
      amount("width", "150 mm"),
      amount("height", "150 mm"),
    ]);

  it("comes out the same after a feature that nearly touched the part is gone", () => {
    // OpenCascade makes up for a tool a fraction of a micrometer from an edge by loosening the edge.
    const disc = [
      sketchOn("Plate_1", TOP, [circle("disc", [30, 20], 20)]),
      extrude("Plate_2", "Plate_1", "NEW", "10 mm"),
    ];
    const split = feature("Split_1", "splitPart", [
      choice("splitType", "SplitType", "PART"),
      written("targets", 'qCreatedBy(makeId("Plate_2"), EntityType.BODY)'),
      written("tool", 'qCreatedBy(makeId("Near_1"), EntityType.FACE)'),
      flag("keepTools", true),
    ]);
    const round = (at: [number, number], radius: number, operation: string) => [
      sketchOn("Next_1", TOP, [circle("next", at, radius)]),
      extrude("Next_2", "Next_1", operation, "20 mm"),
    ];
    for (const [offset, next] of [
      ["49.9998 mm", round([49.98, 20], 0.05, "REMOVE")],
      ["1.9685 in", round([45.05, 20], 5, "ADD")],
      ["1.9685 in", round([50, 18.05], 2, "REMOVE")],
    ] as const) {
      const studio = runtime.partStudio();
      rebuild(studio, [...disc, planeAt("Near_1", offset), split]);
      expect(rebuild(studio, [...disc, ...next]).complete).toBe(true);
    }
    // A hole feature's cut, a tenth of a micrometer from the plate's corner.
    const large = {
      ...drilled,
      parameters: drilled.parameters.map((old) =>
        old.parameterId === "holeDiameterV3" ? amount("holeDiameterV3", "20 mm") : old,
      ),
    };
    const near = { ...spot, entities: [{ ...spot.entities![0]!, x: 0.0099999, y: 0 }] };
    const studio = runtime.partStudio();
    rebuild(studio, [thick, outline, plate, near, large]);
    const result = rebuild(studio, [thick, outline, plate, ...round([0.02, 0.02], 0.05, "REMOVE")]);
    expect(result.volumes).toHaveLength(1);
  });

  it("comes out the same after a shell that couldn't be built, and after being drawn", () => {
    const shell = (id: string, cap: string, thickness: string, outward: boolean) =>
      feature(id, "shell", [
        written("entities", `qCapEntity(makeId("Plate_2"), CapType.${cap}, EntityType.FACE)`),
        amount("thickness", thickness),
        flag("oppositeDirection", outward),
        flag("isHollow", false),
      ]);
    const rounded = [
      thick,
      outline,
      plate,
      feature("Round_1", "fillet", [
        choice("filletType", "FilletType", "EDGE"),
        written("entities", 'qNonCapEntity(makeId("Plate_2"), EntityType.EDGE)'),
        flag("tangentPropagation", true),
        choice("blendControlType", "BlendControlType", "RADIUS"),
        choice("crossSection", "FilletCrossSection", "CIRCULAR"),
        amount("radius", "3 mm"),
      ]),
    ];
    const cut = [
      sketchOn("Next_1", TOP, [circle("next", [50, 10], 3)]),
      extrude("Next_2", "Next_1", "REMOVE", "20 mm"),
    ];
    const studio = runtime.partStudio();
    const failed = rebuild(studio, [...rounded, shell("Shell_1", "START", "1 mm", true)]);
    expect(failed.features.at(-1)!.fault?.message).toMatch(/not supported locally yet/);
    expect(rebuild(studio, rounded).complete).toBe(true);
    const next = rebuild(studio, [...rounded, ...cut]);
    expect(next.complete).toBe(true);
    expect(next.volumes[0]).toBeCloseTo(24000 - (4 - Math.PI) * 9 * 10 - Math.PI * 9 * 10, 6);
    rebuild(studio, [...rounded, shell("Shell_1", "START", "1 mm", true)]);
    expect(rebuild(studio, [...rounded, shell("Shell_1", "START", "1 mm", false)]).complete).toBe(
      true,
    );

    // Where a stop says the trouble is mustn't depend on the mesh the shape was drawn with.
    const drawn = runtime.partStudio();
    const bossed = [thick, outline, plate, round, boss];
    const first = rebuild(drawn, bossed);
    tessellate(first.oc!, first.geometry!);
    const thin = rebuild(drawn, [...bossed, shell("Shell_1", "START", "9 mm", false)]);
    expect(thin.features.at(-1)!.fault?.message).toMatch(/mm/);
  });

  it("follows a pick through a split that did nothing the last time", () => {
    const top = made("CAP_FACE", "FACE", "Plate_2/opExtrude", {
      ...from(...["s1", "s2", "s3", "s4"].map((id) => curve("Plate_1", id))),
      isStart: false,
    });
    const splitBy = (plane: string) =>
      feature("Split_1", "splitPart", [
        choice("splitType", "SplitType", "FACE"),
        written("faceTargets", 'qCapEntity(makeId("Plate_2"), CapType.END, EntityType.FACE)'),
        written("faceTools", `qCreatedBy(makeId("${plane}"), EntityType.FACE)`),
        flag("keepTools", true),
      ]);
    const left = made("SPLIT", "FACE", "Split_1/opSplitFace", {
      derivedFrom: top,
      disambiguationData: [
        {
          disambiguationType: "TOPOLOGY",
          entities: [made("SWEPT_FACE", "FACE", "Plate_2/opExtrude", from(curve("Plate_1", "s4")))],
        },
      ],
    });
    const before = [thick, outline, plate, planeAt("Mid_1", "30 mm"), planeAt("Far_1", "100 mm")];
    const post = [
      feature("On_1", "newSketch", [picks("sketchPlane", left)], {
        btType: "BTMSketch-151",
        entities: [circle("post", [10, 10], 3)],
        constraints: [],
      }),
      extrude("On_2", "On_1", "ADD", "5 mm"),
    ];
    const studio = runtime.partStudio();
    rebuild(studio, [...before, splitBy("Far_1")]);
    const result = rebuild(studio, [...before, splitBy("Mid_1"), ...post]);
    expect(result.complete).toBe(true);
    expect(result.volumes[0]).toBeCloseTo(24000 + Math.PI * 9 * 5, 6);
  });

  it("stops at an id two features have, and no longer once one is gone", () => {
    const studio = runtime.partStudio();
    const again = extrude("Boss_2", "Hole_1", "REMOVE", "50 mm");
    rebuild(studio, [thick, outline, plate, round, boss]);
    const twice = rebuild(studio, [thick, outline, plate, round, boss, dot, again]);
    expect(twice.features.at(-1)!.fault?.message).toMatch(/An id two features have \("Boss_2"\)/);
    expect(twice.features).toHaveLength(5);
    expect(rebuild(studio, [thick, outline, plate, round, boss]).complete).toBe(true);
  });

  it("leaves what a caller loaded alone", () => {
    const own = runtime.load(
      "own/pair.fs",
      `FeatureScript 3095;
import(path : "onshape/std/geometry.fs", version : "3095.0");
export type Pair typecheck canBePair;
export predicate canBePair(value) { value is map; }
export operator+(a is Pair, b is Pair) returns Pair { return { "x" : a.x + b.x } as Pair; }
export const sum = function() { return (({ "x" : 1 } as Pair) + ({ "x" : 2 } as Pair)).x; };
`,
    );
    const sum = () =>
      runtime.interpreter.callFunction(runtime.interpreter.topLevelValue(own, "sum"), []);
    expect(sum()).toBe(3);
    runtime.partStudio().rebuild({ features: all });
    expect(sum()).toBe(3);
  });

  it("forks everything a context knows", () => {
    const whole = { ...row, parameters: [...row.parameters, flag("fullFeaturePattern", true)] };
    const model = (
      untag(rebuild(runtime.partStudio(), replaced(whole)).context) as FsBuiltin<ModelContext>
    ).native;
    const inside = (context: ModelContext) => context as unknown as Record<string, unknown>;
    const fork = model.fork();
    for (const key of Object.keys(model)) {
      const mine = inside(model)[key];
      // What's open while a feature runs, and its picks: nothing between features.
      if (["transactions", "found", "waysAsked", "turned"].includes(key)) continue;
      if (mine instanceof Map || mine instanceof Set) expect(mine.size, key).toBeGreaterThan(0);
      if (Array.isArray(mine)) expect(mine.length, key).toBeGreaterThan(0);
      expect(inside(fork)[key], key).toEqual(mine);
      if (
        typeof mine === "object" &&
        key !== "state" &&
        key !== "version" &&
        key !== "oc" &&
        key !== "lastActiveId"
      )
        expect(inside(fork)[key], key).not.toBe(mine);
    }
  });
});

// A table edit can insert or remove assignments. Keeping an old variable table,
// missing a read through a formula or a missing name, or keeping a pick after its
// input shape changes can all make the drawing disagree with a fresh rebuild.
// A changed sketch or a later pattern seed must also invalidate the old work.
// A shifted pattern can lose its seed order or history. A fault or interruption
// between kept features must never leave the previous suffix in the studio.
describe("replaying after a variable table edit", () => {
  const run = (studio: PartStudio, features: readonly FeatureJson[]) => {
    const ran: string[] = [];
    const result = studio.rebuild(
      { features },
      {
        leaveOut: true,
        onFeature: (_, id) => ran.push(id),
      },
    );
    const fresh = runtime.partStudio().rebuild({ features }, { leaveOut: true });
    expect(outcomes(result)).toEqual(outcomes(fresh));
    expect(result.leftOut).toEqual(fresh.leftOut);
    expect(tessellate(oc!, result.geometry!)).toEqual(tessellate(oc!, fresh.geometry!));
    const history = (built: Rebuild) => {
      const model = built.models.at(-1)!;
      const { origins, lineage, continued } = built.geometry!;
      return {
        origins: [...origins],
        lineage: [...lineage],
        continued: [...continued],
        moved: [...model.snapshot().moved],
        order: features.map(({ featureId }) => model.startOrder([featureId])),
        statuses: features.map(({ featureId }) => keyOf(model.status([featureId]))),
      };
    };
    expect(history(result)).toEqual(history(fresh));
    return { ...result, ran };
  };

  // A different part's height must not rebuild the revolve. The same revolve text can
  // still pick a moved or reversed axis, including one that now crosses the profile.
  // A changed sweep or profile must replace the old solid and its cap history too.
  it("keeps an independent revolve only while its resolved axis, sweep and profile match", () => {
    const studio = runtime.partStudio();
    const turn = (height: string, x = 0, angle = 90, width = 5, reverse = false) => {
      const start: [number, number] = [x, 0];
      const end: [number, number] = [x, 20];
      const result = run(studio, [
        variable("thk", height),
        outline,
        plate,
        sketchOn("Axis", TOP, [line("a", reverse ? end : start, reverse ? start : end)]),
        sketchOn("Profile", TOP, [circle("rim", [80, 10], width)]),
        feature("Turn", "revolve", [
          choice("bodyType", "ExtendedToolBodyType", "SOLID"),
          choice("operationType", "NewBodyOperationType", "NEW"),
          regionsOf("Profile"),
          picks("axis", curve("Axis", "a")),
          flag("fullRevolve", false),
          choice("endBound", "RevolveBoundingType", "BLIND"),
          amount("angle", `${angle} deg`),
        ]),
      ]);
      expect(result.leftOut).toEqual(x === 80 ? ["Turn"] : []);
      return [...result.geometry!.entities.values()].find(
        (entity) => entity.type === "BODY" && entity.createdBy[0] === "Turn",
      )?.shape;
    };
    const first = turn("5 mm");
    expect(first).toBeDefined();
    expect(turn("7 mm") === first).toBe(true);
    const moved = turn("7 mm", 2);
    expect(moved === first).toBe(false);
    const shorter = turn("7 mm", 2, 45);
    expect(shorter === moved).toBe(false);
    const wider = turn("7 mm", 2, 45, 6);
    expect(wider === shorter).toBe(false);
    expect(turn("7 mm", 2, 45, 6, true) === wider).toBe(false);
    expect(turn("7 mm", 80)).toBeUndefined();
  });

  it("keeps both seeds and their full feature pattern across insertion and removal", () => {
    const studio = runtime.partStudio();
    const pattern = {
      ...row,
      parameters: [
        ...row.parameters.map((one) =>
          one.parameterId === "instanceFunction"
            ? { ...one, featureIds: ["Hole_1", "Hole_2"] }
            : one,
        ),
        flag("fullFeaturePattern", true),
      ],
    };
    const shape = [thick, outline, plate, dot, hole, pattern];
    const first = run(studio, shape);
    expect(first.complete).toBe(true);
    const added = run(studio, [variable("extra", "9 mm"), ...shape]);
    expect(added.ran).toEqual(["V_extra", "V_thk"]);
    const removed = run(studio, shape);
    expect(removed.ran).toEqual(["V_thk"]);
    expect(removed.features.at(-1)!.execution).toBe(first.features.at(-1)!.execution);
  });

  it("reruns a fault between two independent solids while keeping both solids", () => {
    const studio = runtime.partStudio();
    const custom = { ...boss, namespace: "d0123456789abcdef01234567::v1::m2" };
    const pin = sketchOn("Pin_1", TOP, [circle("pin", [90, 10], 3)]);
    const shape = [thick, outline, plate, custom, pin, extrude("Pin_2", "Pin_1", "NEW", "4 mm")];
    const first = run(studio, shape);
    expect(first.leftOut).toEqual(["Boss_2"]);
    expect(solidVolumes(first)).toHaveLength(2);
    for (const size of ["3 mm", "6 mm"]) {
      const next = run(studio, [variable("extra", size), ...shape]);
      expect(next.leftOut).toEqual(first.leftOut);
      expect(next.ran).toEqual(["V_extra", "V_thk", "Boss_2"]);
    }
  });

  it("discards the unfinished suffix when interrupted after keeping the sketch", () => {
    const studio = runtime.partStudio();
    const shape = [thick, outline, plate, round, boss];
    run(studio, shape);
    const ran: string[] = [];
    expect(() =>
      studio.rebuild(
        { features: replaced(variable("thk", "12 mm"), shape) },
        {
          onFeature: (_, id) => {
            ran.push(id);
            if (id === "Plate_2") throw new Error("interrupted");
          },
        },
      ),
    ).toThrow("interrupted");
    expect(ran).toEqual(["V_thk", "Plate_2"]);
    expect(run(studio, shape).ran).toEqual(["V_thk", "Plate_2", "Boss_1", "Boss_2"]);
  });

  it("keeps geometry only up to the first changed read, including indirect reads", () => {
    const studio = runtime.partStudio();
    const driven = variable("thk", "#input * 2");
    const shape = [outline, plate, round, boss];
    const first = run(studio, [variable("input", "5 mm"), driven, ...shape]);
    const changed = run(studio, [variable("input", "7 mm"), driven, ...shape]);
    expect(changed.ran).toEqual(["V_input", "V_thk", "Plate_2", "Boss_1", "Boss_2"]);
    expect(first.features[2]!.execution).toBeDefined();
    expect(changed.features[2]!.execution).toBe(first.features[2]!.execution);
    expect(changed.features[3]!.execution).not.toBe(first.features[3]!.execution);
    expect(changed.features[4]!.execution).not.toBe(first.features[4]!.execution);
    expect(solidVolumes(changed)[0]).toBeCloseTo(volume(14, 2, 0, 5, 0), 6);
  });

  it("carries new variables through unchanged parts, patterns and a subsequent edit", () => {
    const studio = runtime.partStudio();
    const first = run(studio, all);
    const more = run(studio, [variable("extra", "9 mm"), ...all]);
    // The drill writes the standard library's hole counter. Run it again.
    expect(more.ran).toEqual(["V_extra", "V_thk", "Drill_1"]);
    expect(more.features.at(-2)!.execution).toBe(first.features.at(-2)!.execution);
    expect(more.features.at(-1)!.variables.has("extra")).toBe(true);
    const less = run(studio, all);
    expect(less.ran).toEqual(["V_thk", "Drill_1"]);
    expect(less.features.at(-1)!.variables.has("extra")).toBe(false);
    const wider = sketchOn("Hole_1", TOP, [circle("hole", [10, 10], 3)]);
    const edited = run(studio, [variable("other", "3 mm"), ...replaced(wider)]);
    expect(edited.ran).toContain("Hole_1");
    expect(edited.ran).toContain("Row_1");
  });

  it("rechecks missing names, and patterns whose later seeds have changed", () => {
    const studio = runtime.partStudio();
    const other = variable("other", "2 mm");
    const missing = run(studio, [other, outline, plate]);
    expect(missing.leftOut).toContain("Plate_2");
    const restored = run(studio, [thick, outline, plate]);
    expect(restored.ran).toContain("Plate_2");
    expect(restored.leftOut).toEqual([]);
    const ahead = [thick, outline, plate, dot, row, hole];
    run(studio, ahead);
    const shallow = extrude("Hole_2", "Hole_1", "REMOVE", "4 mm");
    expect(run(studio, [other, ...replaced(shallow, ahead)]).ran).toContain("Row_1");
  });
});
