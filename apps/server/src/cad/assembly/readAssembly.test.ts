import { assert, it } from "@effect/vitest";
import {
  CadAssembly,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeSignedOutError,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { readAssembly } from "./readAssembly.ts";

// Answers in the shape that real Onshape was recorded with. The failures (R1.1 to R1.10) are in the
// lane's list for reading an assembly.

const decodeAssembly = Schema.decodeEffect(CadAssembly);
const id = (digit: string) => digit.repeat(24);
const [DOCUMENT, OTHER, NOW, OLD, VERSION] = ["d", "e", "1", "2", "3"].map(id) as [
  string,
  string,
  string,
  string,
  string,
];
const [ROBOT, ARM, PLATE, MOTOR] = ["a", "b", "4", "5"].map(id) as [string, string, string, string];

type Json = Record<string, unknown>;
const own = (elementId: string, more: Json = {}) => ({
  documentId: DOCUMENT,
  documentMicroversion: NOW,
  elementId,
  configuration: "default",
  fullConfiguration: "default",
  ...more,
});
const linked = (elementId: string) =>
  own(elementId, { documentId: OTHER, documentMicroversion: OLD, documentVersion: VERSION });
const instance = (name: string, type: string, from: Json, more: Json = {}) => ({
  id: name,
  name: `${name} <1>`,
  type,
  suppressed: false,
  isStandardContent: false,
  ...from,
  ...more,
});
const part = (name: string, from: Json, more: Json = {}) =>
  instance(name, "Part", from, { partId: "JHD", ...more });
const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const at = (path: string, transform: ReadonlyArray<number> = UNMOVED, hidden = false) => ({
  path: path.split("/"),
  transform,
  hidden,
  fixed: false,
});

const read = (robot: {
  readonly instances: ReadonlyArray<Json>;
  readonly occurrences: ReadonlyArray<Json>;
  readonly groups?: ReadonlyArray<Json>;
}) =>
  readWith({
    rootAssembly: { ...own(ROBOT), ...robot },
    subAssemblies: robot.groups ?? [],
    parts: [],
  });
const readWith = (definition: unknown, status = 200, nameStatus = status) =>
  readAssembly({
    bridge: {
      call: ({ path }) =>
        Effect.succeed({
          status: path.endsWith("/elements") ? nameStatus : status,
          headers: {},
          body: path.endsWith("/elements") ? [{ id: ROBOT, name: "Practice robot" }] : definition,
        }),
      session: Stream.fail(new OnshapeSignedOutError()).pipe(Stream.orDie),
    },
    tab: {
      documentId: OnshapeDocumentId.make(DOCUMENT),
      workspaceId: OnshapeWorkspaceId.make(id("9")),
      elementId: OnshapeElementId.make(ROBOT),
    },
    accountId: OnshapeUserId.make(id("c")),
  }).pipe(Effect.map(({ assembly }) => assembly));
const summary = ({ pieces }: CadAssembly) =>
  pieces.map(({ path, state }) => `${path.join("/")} ${state}`);

it.effect("R1.1 R1.6 puts a turned piece where Onshape has it, and says which version it is", () =>
  Effect.gen(function* () {
    // As recorded: a quarter turn to the left, 100 mm along X and 20 mm up.
    const turned = [0, -1, 0, 0.1, 1, 0, 0, 0, 0, 0, 1, 0.02, 0, 0, 0, 1];
    const robot = yield* read({
      instances: [part("Plate", own(PLATE))],
      occurrences: [at("Plate", turned)],
    });
    const columns = [
      [0, 1, 0, 0],
      [-1, 0, 0, 0],
      [0, 0, 1, 0],
      [0.1, 0, 0.02, 1],
    ];
    assert.deepEqual(robot.pieces[0]?.transform, columns.flat());
    assert.strictEqual(robot.ref.microversionId, NOW);
    assert.strictEqual(robot.name, "Practice robot");
    assert.deepEqual(yield* decodeAssembly(robot), robot);
  }),
);

it.effect("R1.2 R1.3 R1.10 lists every copy of a group and what is in it, in Onshape's order", () =>
  Effect.gen(function* () {
    const moved = [1, 0, 0, 0.5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const robot = yield* read({
      instances: [
        instance("Left", "Assembly", own(ARM)),
        part("Belly", own(PLATE)),
        instance("Right", "Assembly", own(ARM)),
      ],
      groups: [
        { ...own(ARM), instances: [part("Tube", own(PLATE)), part("Motor", linked(MOTOR))] },
      ],
      // In another order, as recorded.
      occurrences: [
        at("Right/Motor", moved),
        at("Right", moved),
        at("Belly"),
        at("Left"),
        at("Left/Motor"),
        at("Right/Tube", moved),
        at("Left/Tube"),
      ],
    });
    assert.deepEqual(summary(robot), [
      "Left shown",
      "Left/Tube shown",
      "Left/Motor shown",
      "Belly shown",
      "Right shown",
      "Right/Tube shown",
      "Right/Motor shown",
    ]);
    // Absolute already, so what moves the group is in it once.
    assert.strictEqual(robot.pieces[5]?.transform?.[12], 0.5);
    assert.deepEqual(
      robot.sources.map(({ elementId, versionId }) => [elementId, versionId]),
      [
        [PLATE, null],
        [MOTOR, VERSION],
      ],
    );
    assert.deepEqual(
      robot.pieces.map(({ shape }) => shape?.source ?? null),
      [null, 0, 1, 0, null, 0, 1],
    );
  }),
);

it.effect("R1.4 says of every piece without a shape why it has none", () =>
  Effect.gen(function* () {
    const robot = yield* read({
      instances: [
        part("Gone", own(PLATE), { partId: "" }),
        part("Off", own(PLATE), { suppressed: true }),
        part("Hidden", own(PLATE)),
        instance("Closed", "Assembly", own(ARM)),
        instance("OffGroup", "Assembly", own(ARM), { suppressed: true }),
      ],
      groups: [{ ...own(ARM), instances: [part("Tube", own(PLATE))] }],
      occurrences: [
        at("Gone"),
        at("Hidden", UNMOVED, true),
        at("Closed", UNMOVED, true),
        at("Closed/Tube"),
      ],
    });
    assert.deepEqual(summary(robot), [
      "Gone lost",
      "Off suppressed",
      "Hidden hidden",
      "Closed hidden",
      "Closed/Tube hidden",
      "OffGroup suppressed",
    ]);
    // Showing the group again does not show what was hidden in it.
    assert.deepEqual(
      robot.pieces.map(({ isHidden }) => isHidden),
      [false, false, true, true, false, false],
    );
    // Someone can show it again without another read.
    assert.isNotNull(robot.pieces[2]?.shape);
    assert.isNull(robot.pieces[0]?.shape);
  }),
);

it.effect("R1.5 keeps versions and configurations of one Part Studio apart", () =>
  Effect.gen(function* () {
    const long = { configuration: "Length=1", fullConfiguration: "Length=1" };
    const instances = [
      part("A", own(PLATE)),
      part("B", own(PLATE, long)),
      part("C", own(PLATE, { documentMicroversion: OLD, documentVersion: VERSION })),
      part("D", own(PLATE)),
    ];
    const robot = yield* read({ instances, occurrences: instances.map((one) => at(one.id)) });
    assert.lengthOf(robot.sources, 3);
    assert.deepEqual(
      robot.pieces.map(({ shape }) => shape?.source),
      [0, 1, 2, 0],
    );
  }),
);

it.effect("R1.7 R1.9 keeps the robot when some pieces cannot be read, and names them", () =>
  Effect.gen(function* () {
    const mirrored = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const sheared = [1, 0, 0.0009, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const larger = UNMOVED.map((value, index) => (index === 15 ? value : value * 2));
    const robot = yield* read({
      instances: [
        part("Good", own(PLATE)),
        part("NoDocument", { elementId: PLATE }),
        part("NoPlace", own(PLATE)),
        part("Mirrored", own(PLATE)),
        part("Larger", own(PLATE)),
        part("Sheared", own(PLATE)),
        part("Null", own(PLATE)),
        instance("Arm", "Assembly", own(ARM)),
        instance("NoContents", "Assembly", own(MOTOR)),
        instance("Something", "Feature", own(PLATE)),
      ],
      groups: [{ ...own(ARM), instances: [part("Tube", own(PLATE))] }],
      occurrences: [
        at("Good"),
        // The group has no place, and what is in it does.
        at("Arm/Tube"),
        at("Sheared", sheared),
        { ...at("Null"), transform: null },
        at("NoDocument"),
        at("Mirrored", mirrored),
        at("Larger", larger),
        at("NoContents"),
        at("Something"),
      ],
    });
    assert.deepEqual(summary(robot), [
      "Good shown",
      "NoDocument unreadable",
      "NoPlace unreadable",
      "Mirrored unreadable",
      "Larger unreadable",
      "Sheared unreadable",
      "Null unreadable",
      "Arm shown",
      "Arm/Tube shown",
      "NoContents unreadable",
      "Something unreadable",
    ]);
  }),
);

it.effect("R1.8 ends for a group that contains itself, and reads thousands of pieces", () =>
  Effect.gen(function* () {
    const loop = instance("Loop", "Assembly", own(ARM));
    const robot = yield* read({
      instances: [loop],
      groups: [{ ...own(ARM), instances: [loop] }],
      occurrences: [at("Loop"), at("Loop/Loop")],
    });
    assert.deepEqual(summary(robot), [
      "Loop shown",
      "Loop/Loop shown",
      "Loop/Loop/Loop unreadable",
    ]);

    const bolts = Array.from({ length: 20_000 }, (_, index) => part(`Bolt${index}`, own(PLATE)));
    const large = yield* read({ instances: bolts, occurrences: bolts.map((one) => at(one.id)) });
    assert.lengthOf(large.pieces, 20_000);
    assert.lengthOf(large.sources, 1);
  }),
);

it.effect("R1.7 fails when there is no answer, or one that is no assembly", () =>
  Effect.gen(function* () {
    const failure = new OnshapeUnavailableError({ maybeSent: true, answer: "failed" });
    assert.deepEqual(yield* Effect.flip(readWith({}, 503)), failure);
    const unreadable = new OnshapeUnavailableError({ maybeSent: true, answer: "unreadable" });
    assert.deepEqual(yield* Effect.flip(readWith({ rootAssembly: null })), unreadable);
    assert.deepEqual(yield* Effect.flip(readWith({}, 204)), unreadable);
    // Without its name it is still the robot.
    const definition = { rootAssembly: { ...own(ROBOT), instances: [], occurrences: [] } };
    const unnamed = yield* readWith({ ...definition, subAssemblies: [] }, 200, 503);
    assert.strictEqual(unnamed.name, "Assembly");
  }),
);
