import { assert, it } from "@effect/vitest";
import {
  CadAssembly,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeSignedOutError,
  OnshapeTooLargeError,
  OnshapeUserId,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import { pieceId } from "@t3tools/shared/cadAssembly";
import { holdsOf, mateId } from "@t3tools/shared/cadHolds";
import { holdTargetOf } from "@t3tools/shared/cadHoldTarget";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { readAssembly } from "../assembly/readAssembly.ts";
import { mateQueries, solvePositions } from "./solvePositions.ts";
import recorded from "./fixtures/broken-mate.json" with { type: "json" };

// Most answers are in the shape of Onshape's public API description, and of published samples where that says
// nothing. Real Onshape leaves out the state of every mate, as in the recorded one.

const decodeAssembly = Schema.decodeEffect(CadAssembly);
const id = (digit: string) => digit.repeat(24);
const [DOCUMENT, NOW, ROBOT, MODULE, PLATE] = ["d", "1", "a", "b", "4"].map(id) as [
  string,
  string,
  string,
  string,
  string,
];
type Json = Record<string, unknown>;
const from = (elementId: string) => ({
  documentId: DOCUMENT,
  documentMicroversion: NOW,
  elementId,
  configuration: "default",
  fullConfiguration: "default",
});
const part = (name: string, more: Json = {}) => ({
  id: name,
  name: `${name} <1>`,
  type: "Part",
  suppressed: false,
  partId: "JHD",
  ...from(PLATE),
  ...more,
});
const module = (name: string, more: Json = {}) => ({
  ...part(name, more),
  type: "Assembly",
  ...from(MODULE),
});
const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const at = (path: string, transform: ReadonlyArray<number> = UNMOVED, more: Json = {}) => ({
  path: path.split(" "),
  transform,
  hidden: false,
  fixed: false,
  ...more,
});
const CS = { xAxis: [1, 0, 0], yAxis: [0, 1, 0], zAxis: [0, 0, 1], origin: [0, 0, 0] };
/** `sides` are paths in the assembly that has the mate, empty for its own origin. */
const mate = (name: string, mateType: string, sides: ReadonlyArray<string>, more: Json = {}) => ({
  id: name,
  featureType: "mate",
  suppressed: false,
  status: "OK",
  featureData: {
    name,
    mateType,
    matedEntities: sides.map((path) => ({
      matedOccurrence: path === "" ? [] : path.split(" "),
      matedCS: CS,
    })),
  },
  ...more,
});
const group = (name: string, members: ReadonlyArray<string>, more: Json = {}) => ({
  id: name,
  featureType: "mateGroup",
  suppressed: false,
  status: "OK",
  featureData: { name, occurrences: members.map((path) => ({ occurrence: path.split(" ") })) },
  ...more,
});

interface Robot {
  readonly instances: ReadonlyArray<Json>;
  readonly occurrences: ReadonlyArray<Json>;
  readonly features?: unknown;
  readonly patterns?: unknown;
  /** What is in each copy of the module. */
  readonly inside?: Json;
}
const readWith = (
  answer: (hasMates: boolean) => Effect.Effect<unknown, OnshapeTooLargeError>,
  /** The list of the mates at the top, at the version that the first answer is of. */
  list: Effect.Effect<unknown, OnshapeTooLargeError> = Effect.succeed({}),
) =>
  readAssembly({
    bridge: {
      call: ({ path, query }) =>
        (path.endsWith("/elements")
          ? Effect.succeed([{ id: ROBOT, name: "Practice robot" }])
          : path.endsWith("/features")
            ? list
            : answer(query?.["includeMateFeatures"] === "true")
        ).pipe(Effect.map((body) => ({ status: 200, headers: {}, body }))),
      session: Stream.fail(new OnshapeSignedOutError()).pipe(Stream.orDie),
    },
    tab: {
      documentId: OnshapeDocumentId.make(DOCUMENT),
      workspaceId: OnshapeWorkspaceId.make(id("9")),
      elementId: OnshapeElementId.make(ROBOT),
    },
    accountId: OnshapeUserId.make(id("c")),
  }).pipe(Effect.map(({ assembly }) => assembly));
const definitionOf = ({ instances, occurrences, inside, ...lists }: Robot) => ({
  rootAssembly: { ...from(ROBOT), features: [], patterns: [], instances, occurrences, ...lists },
  subAssemblies: inside ? [{ ...from(MODULE), features: [], patterns: [], ...inside }] : [],
  parts: [],
});
const read = Effect.fnUntraced(function* (robot: Robot) {
  const assembly = yield* readWith(() => Effect.succeed(definitionOf(robot)));
  const { pieces, mates } = assembly;
  // What cannot be saved would keep the robot from opening.
  assert.deepEqual(yield* decodeAssembly(assembly), assembly);
  assert.isDefined(mates);
  const holds = holdsOf({ pieces, mates: mates! });
  const ids = (some: ReadonlyArray<{ readonly path: ReadonlyArray<string> }>) =>
    some.map(({ path }) => pieceId(path));
  return {
    mates: mates!,
    holds,
    unnamed: ids(holds.unnamed),
    resting: ids(holds.resting),
    unsure: ids(holds.unsure),
    /** Of several parts only. */
    bodies: holds.bodies.filter(({ parts }) => parts.length > 1).map(({ parts }) => ids(parts)),
    grounding: (path: string) => holds.groundingOf(path.split(" ")),
  };
});
/** Parts at the top that are where they were drawn. */
const loose = (...names: ReadonlyArray<string>) => ({
  instances: names.map((name) => part(name)),
  occurrences: names.map((name) => at(name)),
});

it.effect("A1 A2 G8 tells what is held from what is not", () =>
  Effect.gen(function* () {
    const parts = loose("Frame", "Plate", "Arm", "Bolt", "Nut", "Old", "Off", "Air1", "Air2");
    const { bodies, unnamed, resting, unsure, holds, grounding } = yield* read({
      instances: parts.instances,
      occurrences: parts.occurrences.with(0, at("Frame", UNMOVED, { fixed: true })),
      features: [
        mate("Fastened 1", "FASTENED", ["Plate", "Frame"]),
        mate("Pivot", "REVOLUTE", ["Arm", "Plate"]),
        group("Group 1", ["Bolt", "Arm"]),
        mate("Broken", "FASTENED", ["Old", "Frame"], { status: "ERROR" }),
        mate("Resting", "FASTENED", ["Off", "Frame"], { suppressed: true }),
        mate("In the air", "FASTENED", ["Air1", "Air2"]),
      ],
    });
    assert.deepEqual(bodies, [
      ["Frame", "Plate"],
      ["Arm", "Bolt"],
      ["Air1", "Air2"],
    ]);
    assert.deepEqual(unnamed, ["Nut"]);
    assert.deepEqual(resting, ["Old", "Off"]);
    assert.deepEqual(unsure, []);
    assert.deepEqual(["Frame", "Plate", "Bolt", "Air1", "Nut"].map(grounding), [
      "fixed",
      "leads-to-fixed",
      "leads-to-fixed",
      "none-found",
      "none-found",
    ]);
    const [joint] = holds.joints;
    assert.lengthOf(holds.joints, 1);
    assert.deepEqual(
      joint?.bodies.map((body) => body?.parts.length),
      [2, 2],
    );
  }),
);

it.effect("G9 says of a mate that it is off and that it is broken", () =>
  Effect.gen(function* () {
    const { mates } = yield* read({
      ...loose("A", "B"),
      features: [mate("M", "FASTENED", ["A", "B"], { suppressed: true, status: "ERROR" })],
    });
    assert.include(mates.features[0], { isOff: true, state: "broken" });
  }),
);

it.effect(
  "A5 F1 puts an axis where it is on the robot, with its sign, in a turned module too",
  () =>
    Effect.gen(function* () {
      // A quarter turn to the left, 100 mm along X. The shaft in it is 20 mm along the module's own X.
      const turned = [0, -1, 0, 0.1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const shaft = [0, -1, 0, 0.1, 1, 0, 0, 0.02, 0, 0, 1, 0, 0, 0, 0, 1];
      const pivot = mate("Pivot", "REVOLUTE", ["Shaft", ""]);
      const along = { ...CS, xAxis: [0, 0, 1], yAxis: [0, 1, 0], zAxis: [-1, 0, 0] };
      pivot.featureData.matedEntities[0]!.matedCS = { ...along, origin: [0.005, 0, 0.03] };
      const { mates } = yield* read({
        instances: [module("Left")],
        occurrences: [at("Left", turned), at("Left Shaft", shaft)],
        inside: { instances: [part("Shaft")], features: [pivot] },
      });
      const [feature] = mates.features;
      if (feature?._tag !== "mate") return assert.fail("It is a mate.");
      const [onShaft, onModule] = feature.ends;
      assert.deepEqual(onShaft.path, ["Left", "Shaft"]);
      assert.deepEqual(onShaft.frame, { at: [0.1, 0.025, 0.03], x: [0, 0, 1], z: [0, -1, 0] });
      // The module's own origin, and not the robot's.
      assert.deepEqual(onModule.path, ["Left"]);
      assert.deepEqual(onModule.frame?.at, [0.1, 0, 0]);
    }),
);

it.effect("A6 G7 keeps the mates of two copies of a module apart, though they share ids", () =>
  Effect.gen(function* () {
    const names = ["Plate", "Shaft"];
    const { mates, bodies, unnamed } = yield* read({
      instances: [module("Left"), module("Right")],
      occurrences: ["Left", "Right"].flatMap((one) => [
        at(one),
        ...names.map((name) => at(`${one} ${name}`)),
      ]),
      features: [
        {
          id: "Gear",
          featureType: "mateRelation",
          suppressed: false,
          status: "OK",
          featureData: {
            name: "Gear 1",
            relationType: "GEAR",
            relationRatio: 0.5,
            reverseDirection: true,
            mates: ["Left", "Right"].map((one) => ({ featureId: "M", occurrence: [one] })),
          },
        },
        mate("Across", "SLIDER", ["Left Shaft", "Right Plate"]),
      ],
      inside: {
        instances: names.map((name) => part(name)),
        features: [mate("M", "FASTENED", names)],
      },
    });
    assert.deepEqual(mates.features.map(mateId), ["Gear", "Across", "Left M", "Right M"]);
    assert.deepEqual(bodies, [
      ["Left Plate", "Left Shaft"],
      ["Right Plate", "Right Shaft"],
    ]);
    const [gear] = mates.features;
    if (gear?._tag !== "relation") return assert.fail("It is a relation.");
    assert.deepEqual(gear.mates.map(mateId), ["Left M", "Right M"]);
    assert.include(gear, { kind: "gear", ratio: 0.5, isReversed: true, length: null });
    // A mate names something in each of them, so neither hangs in the air.
    assert.deepEqual(unnamed, []);
  }),
);

it.effect(
  "A9 what is fixed in a module is not fixed in the robot, and a loose module counts once",
  () =>
    Effect.gen(function* () {
      const { mates, unnamed, grounding } = yield* read({
        instances: [module("Left")],
        occurrences: [at("Left"), at("Left Plate", UNMOVED, { fixed: true }), at("Left Shaft")],
        inside: { instances: [part("Plate"), part("Shaft")] },
      });
      assert.deepEqual(mates.fixed, []);
      assert.deepEqual(unnamed, ["Left"]);
      assert.strictEqual(grounding("Left Plate"), "none-found");
    }),
);

it.effect("A7 A8 keeps a mate to the origin and one to a sketch that is not listed", () =>
  Effect.gen(function* () {
    const { unnamed, grounding, mates } = yield* read({
      ...loose("Frame", "Plate"),
      features: [
        mate("To origin", "FASTENED", ["Frame", ""]),
        mate("To sketch", "FASTENED", ["Plate", "Sketch"]),
      ],
    });
    assert.deepEqual(unnamed, []);
    assert.strictEqual(grounding("Frame"), "leads-to-fixed");
    assert.strictEqual(grounding("Plate"), "none-found");
    const [, toSketch] = mates.features;
    assert.isNull(toSketch?._tag === "mate" ? toSketch.ends[1].frame : undefined);
  }),
);

it.effect(
  "A1 H2 says of copies of a pattern that nobody knows what holds them, for every seed",
  () =>
    Effect.gen(function* () {
      const { mates, unnamed, unsure, bodies } = yield* read({
        ...loose("Bolt", "Nut", "Bolt2", "Nut2"),
        patterns: [
          {
            id: "P",
            name: "Linear 1",
            suppressed: false,
            status: "OK",
            type: "LINEAR",
            seedToPatternInstances: { Bolt: ["Bolt2"], Nut: ["Nut2"] },
          },
        ],
      });
      assert.deepEqual(unnamed, ["Bolt", "Nut"]);
      assert.deepEqual(unsure, ["Bolt2", "Nut2"]);
      assert.deepEqual(bodies, []);
      assert.deepEqual(
        mates.patterns[0]?.from.map(({ seed }) => seed),
        [["Bolt"], ["Nut"]],
      );
    }),
);

it.effect("A12 B4 one odd feature costs neither the robot nor the others", () =>
  Effect.gen(function* () {
    const tangent = {
      ...mate("Tangent 1", "", ["Roller", "Cam"]),
      featureType: "geometryMate",
    };
    const known = yield* read({
      ...loose("A", "B", "C", "D", "Roller", "Cam"),
      features: [
        tangent,
        mate("Magnetic 1", "MAGNETIC", ["C", "D"]),
        mate("M", "FASTENED", ["A", "B"]),
      ],
    });
    assert.deepEqual(
      known.mates.features.map(({ _tag }) => _tag),
      ["other", "other", "mate"],
    );
    assert.deepEqual(known.unnamed, []);
    assert.deepEqual(known.mates.notKnown.owners, []);
    assert.deepEqual(known.bodies, [["A", "B"]]);
    // Of these nobody can say what they name, so it could be any part.
    for (const odd of [null, { id: "X" }, { ...tangent, featureData: { name: "?" } }]) {
      const { unnamed, unsure, bodies } = yield* read({
        ...loose("A", "B", "C"),
        features: [odd, mate("M", "FASTENED", ["A", "B"])],
      });
      assert.deepEqual([unnamed, unsure, bodies], [[], ["C"], [["A", "B"]]]);
    }
  }),
);

it.effect("H1 what Onshape did not say is not known, and never none", () =>
  Effect.gen(function* () {
    for (const lists of [{ features: undefined }, { features: "none" }, { patterns: null }]) {
      const { unnamed, unsure } = yield* read({ ...loose("A"), ...lists });
      assert.deepEqual([unnamed, unsure], [[], ["A"]]);
    }
    const { fixed: _, ...unsaid } = at("B");
    const { unnamed, unsure, mates } = yield* read({
      instances: [part("A"), part("B"), part("C")],
      occurrences: [at("A"), unsaid, { ...at("C"), transform: null }],
    });
    assert.deepEqual([unnamed, unsure], [["A"], ["B", "C"]]);
    assert.deepEqual(mates.notKnown.fixed, [["B"]]);
    // Only in the module of which it did not say.
    const inModule = yield* read({
      instances: [module("Left"), part("A")],
      occurrences: [at("Left"), at("Left Plate"), at("A")],
      features: [mate("M", "FASTENED", ["Left", ""])],
      inside: { instances: [part("Plate"), part("Shaft")], features: undefined },
    });
    assert.deepEqual(inModule.mates.notKnown.owners, [["Left"]]);
    assert.deepEqual(inModule.unnamed, ["A"]);
  }),
);

it.effect("H3 F2 carries a doubt about a mate into what rests on it", () =>
  Effect.gen(function* () {
    const { status: _, ...unsaid } = mate("Unsaid", "FASTENED", ["Plate", "Frame"]);
    const robot = {
      ...loose("Frame", "Plate", "Arm"),
      features: [
        mate("To origin", "FASTENED", ["Frame", ""]),
        unsaid,
        mate("Pivot", "REVOLUTE", ["Arm", "Plate"]),
      ],
    };
    const { holds, grounding, mates } = yield* read(robot);
    assert.strictEqual(mates.features[1]?.state, "unknown");
    assert.deepEqual(["Frame", "Plate", "Arm"].map(grounding), [
      "leads-to-fixed",
      "unconfirmed",
      "unconfirmed",
    ]);
    assert.deepEqual(holds.bodyOf(["Plate"])?.unconfirmed.map(mateId), ["Unsaid"]);
    // Its part can say what the mate does not.
    const [frame, , arm] = robot.occurrences;
    const plate = at("Plate", UNMOVED, { mateStatuses: { Unsaid: "ERROR" } });
    const told = yield* read({ ...robot, occurrences: [frame!, plate, arm!] });
    assert.strictEqual(told.mates.features[1]?.state, "broken");
    assert.strictEqual(told.grounding("Plate"), "none-found");
  }),
);

it.effect("A2 a mate to a switched-off part holds nothing", () =>
  Effect.gen(function* () {
    const { bodies, unnamed, resting } = yield* read({
      instances: [part("A"), part("Off", { suppressed: true })],
      occurrences: [at("A")],
      features: [mate("M", "FASTENED", ["A", "Off"])],
    });
    assert.deepEqual([bodies, unnamed, resting], [[], [], ["A"]]);
  }),
);

it.effect(
  "A10 B1 B3 asks once, and keeps the robot when the answer with its mates is too large",
  () =>
    Effect.gen(function* () {
      const asked: Array<boolean> = [];
      const definition = definitionOf(loose("A"));
      const whole = yield* readWith((hasMates) => {
        asked.push(hasMates);
        return Effect.succeed(definition);
      });
      assert.deepEqual(asked, [true]);
      assert.deepEqual(yield* decodeAssembly(whole), whole);
      const without = yield* readWith((hasMates) =>
        hasMates
          ? Effect.fail(new OnshapeTooLargeError({ limitBytes: 1 }))
          : Effect.succeed(definition),
      );
      assert.lengthOf(without.pieces, 1);
      // Not an empty list, which would say that there are none.
      assert.isFalse("mates" in without);
    }),
);

it.effect("B2 reads a robot of 744 parts in modules with thousands of mates quickly", () =>
  Effect.gen(function* () {
    const inside = Array.from({ length: 185 }, (_, one) => `P${one}`);
    const modules = ["M1", "M2", "M3", "M4"];
    const robot = yield* read({
      instances: [part("Frame"), ...modules.map((one) => module(one))],
      occurrences: [
        at("Frame", UNMOVED, { fixed: true }),
        ...modules.flatMap((one) => [at(one), ...inside.map((name) => at(`${one} ${name}`))]),
      ],
      features: modules.map((one) => mate(`On ${one}`, "FASTENED", [`${one} P0`, "Frame"])),
      inside: {
        instances: inside.map((name) => part(name)),
        features: inside
          .slice(1)
          .flatMap((name, before) =>
            Array.from({ length: 4 }, (_, nth) =>
              mate(`${name} ${nth}`.replace(" ", "-"), "FASTENED", [name, inside[before]!]),
            ),
          ),
      },
    });
    assert.deepEqual(
      robot.bodies.map((body) => body.length),
      [741],
    );
    assert.strictEqual(robot.grounding("M4 P184"), "leads-to-fixed");
  }),
);

it.effect("a pattern with a seed that is no id costs neither the robot nor its other seeds", () =>
  Effect.gen(function* () {
    const pattern = { id: "P", name: "Linear 1", suppressed: false, status: "OK" };
    const { mates, unsure } = yield* read({
      ...loose("Bolt", "Bolt2", "Nut"),
      patterns: [
        { ...pattern, seedToPatternInstances: { "": ["Nut"], " ": ["Nut"], Bolt: ["Bolt2"] } },
        { ...pattern, seedToPatternInstances: null },
      ],
    });
    assert.deepEqual(mates.patterns[0]?.from, [{ seed: ["Bolt"], copies: [["Bolt2"]] }]);
    assert.deepEqual(mates.notKnown, { owners: [[]], fixed: [], unread: 1 });
    assert.deepEqual(unsure, ["Bolt", "Bolt2", "Nut"]);
  }),
);

it.effect("a group is broken when one of its members says so", () =>
  Effect.gen(function* () {
    const { status: _, ...unsaid } = group("G", ["A", "B", "C"]);
    const robot = { ...loose("A", "B", "C"), features: [unsaid] };
    assert.lengthOf((yield* read(robot)).bodies, 1);
    const [a, b, c] = robot.occurrences;
    const told = { ...b!, mateStatuses: { G: "ERROR" } };
    const { bodies, resting } = yield* read({ ...robot, occurrences: [a!, told, c!] });
    assert.deepEqual([bodies, resting], [[], ["A", "B", "C"]]);
  }),
);

it.effect("a group stays in doubt when its first member is switched off", () =>
  Effect.gen(function* () {
    const { status: _, ...unsaid } = group("G", ["Off", "A", "B"]);
    const { bodies, holds } = yield* read({
      instances: [part("Off", { suppressed: true }), part("A"), part("B")],
      occurrences: [at("A"), at("B")],
      features: [unsaid],
    });
    assert.deepEqual(bodies, [["A", "B"]]);
    assert.lengthOf(holds.bodyOf(["A"])!.unconfirmed, 1);
  }),
);

it.effect("does not know whether a module is fixed that Onshape gives no place for", () =>
  Effect.gen(function* () {
    const { mates, unnamed, unsure } = yield* read({
      instances: [module("Left"), part("A")],
      occurrences: [at("Left Plate"), at("A")],
      inside: { instances: [part("Plate")] },
    });
    assert.deepEqual(mates.notKnown.fixed, [["Left"]]);
    assert.deepEqual([unnamed, unsure], [["A"], ["Left"]]);
  }),
);

it.effect("joins a thousand modules of one group", () =>
  Effect.gen(function* () {
    const inside = Array.from({ length: 19 }, (_, one) => `P${one}`);
    const modules = Array.from({ length: 1_000 }, (_, one) => `M${one}`);
    const { bodies } = yield* read({
      instances: modules.map((one) => module(one)),
      occurrences: modules.flatMap((one) => [
        at(one),
        ...inside.map((name) => at(`${one} ${name}`)),
      ]),
      features: [group("All", modules)],
      inside: { instances: inside.map((name) => part(name)) },
    });
    assert.deepEqual(
      bodies.map((body) => body.length),
      [19_000],
    );
  }),
);

/** From real Onshape, with other ids: a broken mate, one that is off, a pattern, groups, and a module twice. */
it.effect("says of the mates on real Onshape which one is broken", () =>
  Effect.gen(function* () {
    const { definition, list } = recorded;
    const statesWith = Effect.fnUntraced(function* (answer: Parameters<typeof readWith>[1]) {
      const { mates } = yield* readWith(() => Effect.succeed(definition), answer);
      return mates!.features.map(
        ({ name, owner, state, isOff }) =>
          `${name}${owner.length > 0 ? " in a module" : ""}: ${state}${isOff ? ", off" : ""}`,
      );
    });
    assert.deepEqual(yield* statesWith(Effect.succeed(list)), [
      "Revolute 1: broken",
      "Group 1: ok",
      "Parallel 1: ok, off",
      "2-group-1: ok",
      "2-group-2: ok",
      "2-group-3: ok",
      "Revolute 1 in a module: unknown",
      "Revolute 1 in a module: unknown",
    ]);
    const failed = yield* statesWith(Effect.fail(new OnshapeTooLargeError({ limitBytes: 1 })));
    assert.isTrue(failed.every((line) => line.includes("unknown")));
    // Of another version, not whole, or without the mate itself.
    const features = list.features.slice(1);
    for (const wrong of [
      { sourceMicroversion: id("7") },
      { microversionSkew: true },
      { isComplete: false },
      { features },
    ])
      assert.include(
        yield* statesWith(Effect.succeed({ ...list, ...wrong })),
        "Revolute 1: unknown",
      );
    const inactive = Object.fromEntries(
      Object.entries(list.featureStates).map(([key, one]) => [key, { ...one, inactive: true }]),
    );
    const resting = yield* statesWith(Effect.succeed({ ...list, featureStates: inactive }));
    assert.include(resting, "Group 1: ok, off");
  }),
);

it.effect(
  "a group goes on without a member that is gone, and one that is left alone is held to nothing",
  () =>
    Effect.gen(function* () {
      const inGroup = (...members: ReadonlyArray<string>) => ({
        id: "Together",
        featureType: "mateGroup",
        suppressed: false,
        status: "OK",
        featureData: {
          name: "Together",
          occurrences: members.map((one) => ({ occurrence: [one] })),
        },
      });
      const { instances, occurrences } = loose("Frame", "Plate", "Gone");
      // Seen on real Onshape: a copy whose part is gone stays, with an empty id.
      const gone = instances.map((one) => (one.id === "Gone" ? { ...one, partId: "" } : one));
      const pair = yield* read({
        instances: gone,
        occurrences,
        features: [inGroup("Frame", "Gone")],
      });
      assert.deepEqual(pair.holds.active, []);
      assert.deepEqual(pair.resting, ["Frame"]);
      const three = inGroup("Frame", "Plate", "Gone");
      const rest = yield* read({ instances: gone, occurrences, features: [three] });
      assert.deepEqual(rest.bodies, [["Frame", "Plate"]]);
    }),
);

it.effect("can hold a part to one that hangs on a module, whose own mates have no state", () =>
  Effect.gen(function* () {
    const inside = mate("Inside", "FASTENED", ["Shaft", "Plate"], { status: undefined });
    const outside = mate("Outside", "FASTENED", ["Frame", "Left Plate"]);
    const targetWith = (more: Json) =>
      Effect.gen(function* () {
        const { pieces, sources, mates } = yield* readWith(() =>
          Effect.succeed(
            definitionOf({
              instances: [part("Frame"), module("Left")],
              occurrences: [at("Frame"), at("Left"), at("Left Shaft"), at("Left Plate")],
              features: [{ ...outside, ...more }],
              inside: { instances: [part("Shaft"), part("Plate")], features: [inside] },
            }),
          ),
        );
        return holdTargetOf({ pieces, sources, mates: mates! }, "Frame");
      });
    assert.isObject(yield* targetWith({}));
    // Of one at the top itself it has to be known.
    assert.strictEqual(yield* targetWith({ status: undefined }), "mates-not-known");
  }),
);

// A stale feature list, two candidate connectors, a variable offset, or a query on a different
// occurrence must never authorize movement. A placed subassembly moves once, including its children.
// A second constraint, a fixed member, missing geometry or a changed axis must stop the whole solve.
const axle = (kind = "REVOLUTE", offset = "10 mm", path = "Post") => {
  const connector = (id: string, on: string, transform: Json[] = []) => ({
    featureType: "mateConnector",
    implicit: false,
    featureId: id,
    suppressed: false,
    namespace: "",
    parameters: [
      { parameterId: "originType", value: "ON_ENTITY" },
      {
        parameterId: "originQuery",
        queries: [
          {
            btType: "BTMInferenceQueryWithOccurrence-1083",
            inferenceType: "CENTER",
            path: [on],
            deterministicIds: ["edge"],
            secondEntityQuery: "",
            secondDeterministicId: "",
            entityQuery: 'query=qCompressed(1.0,"' + id + '",id);',
          },
        ],
      },
      ...transform,
    ],
  });
  const features = [
    connector("base", path, [
      { parameterId: "transform", value: true },
      { parameterId: "translationX", expression: "0 m" },
      { parameterId: "translationY", expression: "0 m" },
      { parameterId: "translationZ", expression: offset },
      { parameterId: "rotationType", value: "ABOUT_Z" },
      { parameterId: "rotation", expression: "0 rad" },
    ]),
    connector("cap", "Wheel"),
    {
      featureType: "mate",
      featureId: "Axle",
      suppressed: false,
      namespace: "",
      parameters: [
        { parameterId: "mateType", value: kind },
        {
          parameterId: "mateConnectorsQuery",
          queries: ["base", "cap"].map((featureId) => ({
            btType: "BTMFeatureQueryWithOccurrence-157",
            featureId,
            path: [],
          })),
        },
      ],
    },
    { featureType: "mateGroup", featureId: "Together" },
  ];
  const def = definitionOf({
    instances: [
      part("Post", { partId: "post" }),
      part("Wheel"),
      module("Kit"),
      part("Other", { partId: "other" }),
    ],
    occurrences: [
      at("Post"),
      at("Wheel", [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      at("Kit"),
      at("Kit Bolt", UNMOVED.with(3, 0.2)),
      at("Other"),
    ],
    inside: { instances: [part("Bolt")] },
    features: [mate("Axle", kind, ["Post", "Wheel"]), group("Together", ["Wheel", "Kit"])],
  });
  return readWith(
    () => Effect.succeed(def),
    Effect.succeed({
      isComplete: true,
      microversionSkew: false,
      sourceMicroversion: NOW,
      features,
      featureStates: Object.fromEntries(
        features.map((f) => [f.featureId, { featureStatus: "OK", inactive: false }]),
      ),
    }),
  ).pipe(Effect.flatMap(decodeAssembly));
};
const made = [{ partId: "new", syncedPartId: "post" }];
const circle = {
  query: 'qCompressed(1.0,"base",id)',
  partId: "new",
  at: [0, 0, 0.04],
  z: CS.zAxis,
  x: CS.xAxis,
};

const originalCircle = { ...circle, partId: "post", at: [0, 0, -0.01] };

it.effect(
  "moves the wheel and its nested bolt once, preserving the angle and the axial offset",
  () =>
    Effect.gen(function* () {
      const assembly = yield* axle();
      const source = { ...assembly.ref, elementId: OnshapeElementId.make(PLATE) };
      assert.deepEqual(mateQueries(assembly, source), [circle.query, 'qCompressed(1.0,"cap",id)']);
      assert.deepEqual(
        mateQueries(assembly, { ...source, microversionId: OnshapeMicroversionId.make(id("2")) }),
        [],
      );
      assert.deepEqual(solvePositions(assembly, 0, made, [circle], [originalCircle]), [
        { id: "Wheel", place: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0.05, 1] },
        { id: "Kit", place: UNMOVED.with(14, 0.05) },
        { id: "Kit Bolt", place: UNMOVED.with(12, 0.2).with(14, 0.05) },
      ]);
      assert.deepEqual(
        solvePositions(assembly, 0, made, [{ ...circle, at: [0, 0, -0.01] }], [originalCircle]),
        [],
      );
      assert.strictEqual(
        solvePositions(
          { ...assembly, mates: { ...assembly.mates!, fixed: [["Kit"]] } },
          0,
          made,
          [circle],
          [originalCircle],
        ),
        null,
      );
    }),
);

it.effect("waits for Onshape on a slider or an unproven connector", () =>
  Effect.gen(function* () {
    for (const assembly of [
      yield* axle("SLIDER"),
      yield* axle("REVOLUTE", "#length"),
      yield* axle("REVOLUTE", "10 mm", "Other"),
    ])
      assert.strictEqual(solvePositions(assembly, 0, made, [circle], [originalCircle]), null);
  }),
);

it.effect("waits if the edge is missing, ambiguous, on another body or tilted", () =>
  Effect.gen(function* () {
    const assembly = yield* axle();
    for (const centers of [
      [],
      [circle, circle],
      [{ ...circle, partId: "another" }],
      [{ ...circle, z: [0, 1, 0] }],
    ])
      assert.strictEqual(solvePositions(assembly, 0, made, centers, [originalCircle]), null);
  }),
);

it.effect("requires a unique original circle on the synced solid at the saved connector", () =>
  Effect.gen(function* () {
    const assembly = yield* axle();
    for (const before of [
      [],
      [originalCircle, originalCircle],
      [{ ...originalCircle, partId: "wrong" }],
      [{ ...originalCircle, at: [0, 0, 0.01] }],
      [{ ...originalCircle, z: [0, 0, -1] }],
    ])
      assert.strictEqual(solvePositions(assembly, 0, made, [circle], before), null);
  }),
);

it.effect("waits when the group is also tied to a second changing part", () =>
  Effect.gen(function* () {
    const assembly = yield* axle();
    const mates = assembly.mates!;
    const [first, group] = mates.features;
    if (first?._tag !== "mate" || !group) return assert.fail("Expected one mate and a group");
    const query = 'qCompressed(1.0,"second",id)';
    const second = {
      ...first,
      id: "Second",
      ends: [
        { ...first.ends[0], path: ["Other"], center: { query, offset: 0.01 } },
        first.ends[1],
      ] as const,
    };
    const solve = (features: typeof mates.features) =>
      solvePositions(
        { ...assembly, mates: { ...mates, features: [...features, group] } },
        0,
        [...made, { partId: "new2", syncedPartId: "other" }],
        [circle, { ...circle, partId: "new2", query, at: [0, 0, 0.08] }],
        [originalCircle, { ...originalCircle, partId: "other", query }],
      );
    assert.strictEqual(solve([first])?.length, 3);
    assert.strictEqual(solve([second])?.length, 3);
    assert.strictEqual(solve([first, second]), null);
  }),
);
