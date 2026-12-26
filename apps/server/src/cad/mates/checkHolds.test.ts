import { assert, it } from "@effect/vitest";

import { checkHoldable, checkHolds, fingerprintOf, isSameRobot } from "./checkHolds.ts";
import broken from "./fixtures/broken-mate.json" with { type: "json" };
import recorded from "./fixtures/held-parts.json" with { type: "json" };
import type { RobotRead } from "./robotRead.ts";

// How it could go wrong. Passing although: something else moved, turned, was fixed, hidden, locked or came
// loose; a mate, a limit or a ratio changed; an older mate broke, by the hold or by a size changed in the same
// send; the group is missing, off, inactive, broken or of other parts; Onshape left something out, or the two
// answers are of different versions. Stopping although: only the version, a node id or the last digit differs.

type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };
const id = (digit: string) => digit.repeat(24);
const [DOCUMENT, ROBOT, MODULE, STUDIO] = ["d", "a", "b", "4"].map(id) as [
  string,
  string,
  string,
  string,
];
const rowsAt = (x: number, turned = 0) => {
  const [c, s] = [Math.cos(turned), Math.sin(turned)];
  return [c, -s, 0, x, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
};

/** The list names what is in a group in a way of its own. */
const pairOf = ({ featureData }: JsonObject): ReadonlyArray<JsonObject> => {
  const { occurrences } = (featureData ?? {}) as {
    readonly occurrences?: ReadonlyArray<{ readonly occurrence: ReadonlyArray<string> }>;
  };
  const queries = occurrences?.map(({ occurrence }) => ({ path: occurrence }));
  return queries ? [{ parameterId: "occurrencesQuery", queries }] : [];
};
interface Made {
  readonly version?: string;
  readonly at?: Readonly<Record<string, ReadonlyArray<number> | null>>;
  readonly occurrence?: Readonly<Record<string, JsonObject>>;
  readonly instance?: Readonly<Record<string, JsonObject>>;
  readonly features?: ReadonlyArray<JsonObject>;
  readonly states?: Readonly<Record<string, JsonObject>>;
  readonly parameters?: Readonly<Record<string, ReadonlyArray<JsonObject>>>;
  readonly root?: JsonObject;
  readonly module?: JsonObject;
  readonly list?: JsonObject;
  readonly without?: ReadonlyArray<string>;
  readonly definition?: JsonObject;
  /** More assemblies beside the module. */
  readonly groups?: ReadonlyArray<JsonObject>;
}
/** The version of the read that it is in. */
const NOW = "of this read";
const assemblyOf = (elementId: string) => ({
  documentId: DOCUMENT,
  documentMicroversion: NOW,
  elementId,
  fullConfiguration: "default",
  features: [],
  patterns: [],
  parametricInstances: [],
});
const mate = (name: string, type: string, sides: ReadonlyArray<string>, more: JsonObject = {}) => ({
  id: name,
  featureType: "mate",
  suppressed: false,
  status: "OK",
  featureData: {
    name,
    mateType: type,
    matedEntities: sides.map((path) => ({ matedOccurrence: path.split(" ") })),
  },
  ...more,
});
const group = (name: string, members: ReadonlyArray<string>, more: JsonObject = {}) => ({
  id: name,
  featureType: "mateGroup",
  suppressed: false,
  status: "OK",
  featureData: { name, occurrences: members.map((path) => ({ occurrence: path.split(" ") })) },
  ...more,
});
const CS = { origin: [0, 0, 0], xAxis: [1, 0, 0], zAxis: [0, 0, 1] };
const PIVOT = mate("Pivot", "REVOLUTE", ["Arm", "Frame"]);
const HELD = group("Held", ["Brace", "Frame"]);
const PIECES = ["Frame", "Arm", "Left", "Left Shaft", "Right", "Right Shaft"];

const stamped = (json: JsonObject, version: string): JsonObject =>
  JSON.parse(JSON.stringify(json).replaceAll(NOW, version)) as JsonObject;

/** A frame, an arm that turns on it, and two copies of a module. A brace is put on it. */
const robot = (names: ReadonlyArray<string>, made: Made = {}): RobotRead => {
  const { version = id("1"), features = [PIVOT], without = [] } = made;
  const from = (elementId: string) => ({
    documentId: DOCUMENT,
    documentMicroversion: version,
    elementId,
    fullConfiguration: "default",
  });
  const instanceOf = (name: string) => ({
    id: name,
    name: `${name} <1>`,
    suppressed: false,
    metadataHref: `https://example.com/${version}/${name}`,
    ...(name === "Left" || name === "Right"
      ? { type: "Assembly", ...from(MODULE) }
      : { type: "Part", partId: "JHD", ...from(STUDIO) }),
    ...made.instance?.[name],
  });
  const all = features.map((feature) => feature);
  return {
    definition: {
      rootAssembly: {
        ...from(ROBOT),
        isRigid: false,
        patterns: [],
        parametricInstances: [],
        features: all,
        instances: names.filter((name) => !name.includes(" ")).map(instanceOf),
        occurrences: names
          .filter((name) => !without.includes(name))
          .map((name) => ({
            path: name.split(" "),
            transform: made.at?.[name] === undefined ? rowsAt(names.indexOf(name)) : made.at[name]!,
            fixed: name === "Frame",
            hidden: name === "Right Shaft",
            mateStatuses: null,
            ...made.occurrence?.[name],
          })),
        ...made.root,
      },
      subAssemblies: [
        {
          ...from(MODULE),
          isRigid: true,
          patterns: [],
          parametricInstances: [],
          features: [],
          instances: [instanceOf("Shaft")],
          ...stamped(made.module ?? {}, version),
        },
        ...(made.groups ?? []).map((one) => stamped(one, version)),
      ],
      parts: [{ ...from(STUDIO), partId: "JHD", mateConnectors: [] }],
      ...made.definition,
    } as never,
    list: {
      isComplete: true,
      microversionSkew: false,
      sourceMicroversion: version,
      features: all.map((feature) => ({
        featureId: feature["id"]!,
        nodeId: `${version}${feature["id"] as string}`,
        btType: feature["featureType"] === "mateGroup" ? "BTMMateGroup-65" : "BTMMate-64",
        suppressed: feature["suppressed"]!,
        parameters: made.parameters?.[feature["id"] as string] ?? pairOf(feature),
      })),
      featureStates: Object.fromEntries(
        all.map((feature) => [
          feature["id"] as string,
          {
            featureStatus: feature["status"]!,
            inactive: false,
            ...made.states?.[feature["id"] as string],
          },
        ]),
      ),
      ...made.list,
    } as never,
  };
};
const listOf = (made: Made) =>
  (robot([], made).list as { readonly features: ReadonlyArray<JsonObject> }).features;
const WITH = [...PIECES, "Brace"];
const start = robot(PIECES);
const check = (after: Made, before: Made = {}, from: RobotRead = start) =>
  checkHolds({
    start: from,
    before: robot(WITH, { version: id("2"), ...before }),
    after: robot(WITH, { version: id("3"), features: [PIVOT, HELD], ...after }),
    inserted: ["Brace"],
    edited: [STUDIO],
    renamed: [],
    groups: [{ id: "Held", members: ["Brace", "Frame"] }],
  });
const wordsOf = ({ faults }: ReturnType<typeof checkHolds>) =>
  faults.map((fault) => (fault._tag === "not-said" ? fault._tag : `${fault._tag} ${fault.name}`));
const faultsOf = (...of: Parameters<typeof check>) => wordsOf(check(...of));

it("passes when the group is all that is new", () => {
  assert.deepEqual(check({}), { faults: [], moved: [] });
});

it("does not mind another version, other node ids, the last digits and what the group says itself", () => {
  const near = rowsAt(1 + 4e-8, 1e-7);
  const occurrence = {
    Brace: { mateStatuses: { Held: "OK" } },
    Frame: { mateStatuses: { Held: "OK" } },
  };
  assert.deepEqual(faultsOf({ at: { Arm: near }, occurrence }), []);
});

it("says how far something else moved or turned, however hidden or deep it is", () => {
  const { faults } = check({
    at: { Arm: rowsAt(1, Math.PI / 2), "Right Shaft": rowsAt(5.25), Brace: rowsAt(6.001) },
  });
  assert.deepEqual(
    faults.map((fault) =>
      fault._tag === "moved"
        ? [fault.path.join(" "), Number(fault.meters.toFixed(6)), Number(fault.degrees.toFixed(3))]
        : fault._tag,
    ),
    [
      ["Arm", 0, 90],
      ["Right Shaft", 0.25, 0],
      ["Brace", 0.001, 0],
    ],
  );
  // Far below what anybody sees, and still more than rounding.
  assert.deepEqual(faultsOf({ at: { Arm: rowsAt(1, 1e-5) } }), ["moved Arm <1>"]);
  assert.deepEqual(faultsOf({ at: { Arm: rowsAt(1 + 1e-6) } }), ["moved Arm <1>"]);
});

it("stops when something was fixed, hidden, locked, replaced, taken out or put in", () => {
  assert.deepEqual(faultsOf({ occurrence: { Arm: { fixed: true } } }), ["changed Arm <1>"]);
  assert.deepEqual(faultsOf({ occurrence: { Arm: { hidden: true } } }), ["changed Arm <1>"]);
  assert.deepEqual(faultsOf({ occurrence: { Arm: { mateStatuses: { Pivot: "ERROR" } } } }), [
    "changed Arm <1>",
  ]);
  assert.deepEqual(faultsOf({ instance: { Arm: { partId: "" } } }), ["changed Arm <1>"]);
  assert.deepEqual(faultsOf({ instance: { Arm: { errorStatus: "ERROR" } } }), ["changed Arm <1>"]);
  assert.deepEqual(faultsOf({ module: { isRigid: false } }), ["changed Left <1>"]);
  assert.deepEqual(faultsOf({ root: { isRigid: true } }), ["changed the assembly"]);
  const without = robot(PIECES.slice(0, -2).concat("Brace"), {
    version: id("3"),
    features: [PIVOT, HELD],
  });
  const both = { inserted: ["Brace"], groups: [], edited: [STUDIO], renamed: [] };
  const names = (read: RobotRead) =>
    checkHolds({ start, before: robot(WITH), after: read, ...both }).faults.map(({ _tag }) => _tag);
  assert.include(names(without), "gone");
  assert.include(names(robot([...WITH, "Other"])), "added");
});

it("stops when a mate, its limits or a ratio changed though nothing moved", () => {
  const limit = (expression: string) => ({
    parameters: { Pivot: [{ parameterId: "limitAxialZMax", expression }] },
  });
  assert.deepEqual(faultsOf(limit("90 deg"), limit("90 deg"), robot(PIECES, limit("90 deg"))), []);
  assert.deepEqual(faultsOf(limit("45 deg"), limit("90 deg"), robot(PIECES, limit("90 deg"))), [
    "changed Pivot",
  ]);
  for (const changed of [
    { ...PIVOT, suppressed: true },
    { ...PIVOT, status: "ERROR" },
    mate("Pivot", "FASTENED", ["Arm", "Frame"]),
    mate("Pivot", "REVOLUTE", ["Arm", "Left"]),
  ])
    assert.deepEqual(faultsOf({ features: [changed, HELD] }), ["changed Pivot"]);
  assert.deepEqual(faultsOf({ states: { Pivot: { inactive: true } } }), ["changed Pivot"]);
  assert.deepEqual(faultsOf({ features: [HELD] }), ["gone Pivot"]);
  const other = group("Other", ["Arm", "Frame"]);
  assert.deepEqual(faultsOf({ features: [PIVOT, HELD, other] }), ["added Other"]);
});

it("stops when the group is not there as it was sent, or does not work", () => {
  const FAULT = ["not-held Brace <1>"];
  assert.deepEqual(faultsOf({ features: [PIVOT] }), FAULT);
  for (const held of [
    group("Held", ["Brace", "Arm"]),
    group("Held", ["Brace", "Frame", "Arm"]),
    group("Held", ["Brace"]),
    { ...HELD, status: "INFO" },
    { ...HELD, suppressed: true },
    { ...HELD, status: "ERROR" },
    { ...HELD, status: "WARNING" },
    { ...HELD, featureType: "mate" },
  ])
    assert.deepEqual(faultsOf({ features: [PIVOT, held] }), FAULT);
  assert.deepEqual(faultsOf({ states: { Held: { inactive: true } } }), FAULT);
  assert.deepEqual(faultsOf({ states: { Held: { featureStatus: "ERROR" } } }), FAULT);
  assert.deepEqual(faultsOf({ states: { Held: { featureStatus: "INFO" } } }), FAULT);
  // The two answers have to agree, and the definition does not have to have the pair.
  assert.deepEqual(faultsOf({ parameters: { Held: pairOf(group("Held", ["Brace", "Arm"])) } }), [
    "not-said",
  ]);
  assert.deepEqual(faultsOf({ parameters: { Held: [] } }), ["not-said"]);
  const isOk = { states: { Held: { featureStatus: "OK" } } };
  for (const status of ["INFO", "ERROR"])
    assert.deepEqual(faultsOf({ features: [PIVOT, { ...HELD, status }], ...isOk }), FAULT);
  assert.deepEqual(faultsOf({ features: [PIVOT, { ...HELD, status: "" }], ...isOk }), ["not-said"]);
  const listed = listOf({ features: [PIVOT, HELD] });
  const isOffAbove = listed.map((one) =>
    one["featureId"] === "Held" ? { ...one, parentSuppressed: true } : one,
  );
  assert.deepEqual(faultsOf({ list: { features: isOffAbove } }), FAULT);
  const brief = { ...HELD, featureData: { name: "Held" } };
  const pair = { parameters: { Held: pairOf(HELD) } };
  assert.deepEqual(faultsOf({ features: [PIVOT, brief], ...pair }), []);
});

it("stops when the new part came in fixed or held, because the group would pass that on", () => {
  const isFixed = { occurrence: { Brace: { fixed: true } } };
  assert.deepEqual(faultsOf(isFixed, isFixed), ["not-loose Brace <1>"]);
  const early = group("Early", ["Brace", "Arm"]);
  assert.deepEqual(faultsOf({ features: [PIVOT, early, HELD] }, { features: [PIVOT, early] }), [
    "not-loose Brace <1>",
    "added Early",
  ]);
  // However it is said.
  const says = { occurrence: { Brace: { mateStatuses: { Pivot: "ERROR" } } } };
  assert.deepEqual(faultsOf(says, says), ["not-loose Brace <1>"]);
  const connector = {
    id: "C",
    featureType: "mateConnector",
    suppressed: false,
    status: "OK",
    featureData: { name: "C", occurrence: ["Brace"] },
  };
  assert.include(
    faultsOf({ features: [PIVOT, connector, HELD] }, { features: [PIVOT, connector] }),
    "not-loose Brace <1>",
  );
  const isSketch = { instance: { Brace: { type: "Feature" } } };
  assert.include(faultsOf(isSketch, isSketch), "not-loose Brace <1>");
  const isWrong = { instance: { Brace: { errorStatus: "ERROR" } } };
  assert.include(faultsOf(isWrong, isWrong), "not-loose Brace <1>");
});

it("holds only to a part that is on, shown, and in no group or pattern yet", () => {
  const always = (made: Made) =>
    faultsOf(made, { features: [PIVOT], ...made }, robot(PIECES, made));
  const FAULT = ["not-held Brace <1>"];
  assert.deepEqual(always({}), []);
  assert.deepEqual(always({ occurrence: { Frame: { hidden: true } } }), FAULT);
  assert.deepEqual(always({ instance: { Frame: { partId: "" } } }), FAULT);
  assert.deepEqual(always({ instance: { Frame: { suppressed: true } } }), FAULT);
  assert.deepEqual(always({ instance: { Frame: { status: "DeletedElement" } } }), FAULT);
  const pattern = { id: "P", name: "P", suppressed: false, status: "OK" };
  const copies = { ...pattern, seedToPatternInstances: { Arm: ["Frame"] } };
  assert.deepEqual(always({ root: { patterns: [copies] } }), FAULT);
  const seed = { ...pattern, seedToPatternInstances: { Frame: ["Arm"] } };
  assert.deepEqual(always({ root: { patterns: [seed] } }), []);
  const old = { ...group("Old", ["Frame", "Arm"]), suppressed: true };
  assert.deepEqual(
    faultsOf({ features: [old, HELD] }, { features: [old] }, robot(PIECES, { features: [old] })),
    FAULT,
  );
  // Also when only one of the two answers has it.
  const without = (type: string, name: string) => (made: Made) => ({
    ...made,
    list: {
      features: listOf(made).map((one) =>
        one["featureId"] === "Old" ? { ...one, btType: type, name } : one,
      ),
    },
  });
  const other = { ...old, featureType: "somethingNew" };
  for (const [feature, change] of [
    [old, without("BTMSomethingNew-1", "Old")],
    [other, without("BTMMateGroup-65", "Old")],
  ] as const) {
    const [first, last] = [change({ features: [feature] }), change({ features: [feature, HELD] })];
    assert.deepEqual(faultsOf(last, first, robot(PIECES, first)), ["not-said"]);
  }
});

it("takes an id that looks like a number for an id", () => {
  const ratio = (relationRatio: number) => ({
    ...mate("2", "REVOLUTE", ["Arm", "Frame"]),
    featureData: { name: "2", relationRatio },
  });
  assert.deepEqual(
    faultsOf(
      { features: [ratio(1), HELD] },
      { features: [ratio(2)] },
      robot(PIECES, { features: [ratio(1)] }),
    ),
    ["changed 2"],
  );
});

it("stops when a size in the same send broke a mate, and shows what that send moved", () => {
  const broken = { ...PIVOT, status: "ERROR" };
  assert.deepEqual(faultsOf({ features: [broken, HELD] }, { features: [broken] }), [
    "changed Pivot",
  ]);
  // Whichever of the two answers says it.
  const inList = { states: { Pivot: { featureStatus: "OK" } } };
  assert.deepEqual(
    faultsOf({ features: [broken, HELD], ...inList }, { features: [broken], ...inList }),
    ["changed Pivot"],
  );
  const moved = { at: { Arm: rowsAt(1.5) } };
  const shown = check(moved, moved);
  assert.deepEqual(shown.faults, []);
  assert.deepEqual(
    shown.moved.map(({ name, meters }) => [name, meters]),
    [["Arm <1>", 0.5]],
  );
  // One that was broken before stays as it was.
  const old = { features: [broken] };
  assert.deepEqual(faultsOf({ features: [broken, HELD] }, old, robot(PIECES, old)), []);
});

it("stops when a new part would tie together two that were there, or another new one", () => {
  const both = (
    groups: ReadonlyArray<readonly [string, string, string]>,
    inserted = ["Brace", "Strut"],
  ) => {
    const features = [PIVOT, ...groups.map(([name, ...members]) => group(name, members))];
    const names = [...WITH, "Strut"];
    return wordsOf(
      checkHolds({
        start,
        before: robot(names, { version: id("2") }),
        after: robot(names, { version: id("3"), features }),
        inserted,

        edited: [STUDIO],
        renamed: [],
        groups: groups.map(([name, added, target]) => ({ id: name, members: [added, target] })),
      }),
    );
  };
  assert.deepEqual(
    both([
      ["One", "Brace", "Frame"],
      ["Two", "Strut", "Frame"],
    ]),
    [],
  );
  assert.deepEqual(
    both([
      ["One", "Brace", "Frame"],
      ["Two", "Strut", "Arm"],
    ]),
    [],
  );
  // One of them stays loose, and that is as it should be.
  assert.deepEqual(both([["One", "Brace", "Frame"]]), []);
  assert.deepEqual(
    both([
      ["One", "Brace", "Frame"],
      ["Two", "Brace", "Arm"],
    ]),
    ["not-held Brace <1>"],
  );
  assert.deepEqual(
    both([
      ["One", "Brace", "Frame"],
      ["Two", "Strut", "Brace"],
    ]),
    ["not-held Strut <1>"],
  );
  // Neither one that was there, nor a whole module.
  assert.include(both([["One", "Arm", "Frame"]]), "not-loose Arm <1>");
  assert.deepEqual(both([["One", "Brace", "Left"]]), ["not-held Brace <1>"]);
  assert.include(both([["One", "Brace", "Frame"]], ["Strut"]), "not-loose Brace <1>");
});

it("believes a part that says its group is broken, and only leaves out what that group says", () => {
  const says = (name: string, status: string) => ({
    occurrence: { [name]: { mateStatuses: { Held: status } } },
  });
  assert.include(faultsOf(says("Brace", "ERROR")), "not-held Brace <1>");
  assert.include(faultsOf(says("Frame", "ERROR")), "not-held Brace <1>");
  // An older mate in a module can have the same id.
  const inModule = { module: { features: [mate("Held", "FASTENED", ["Shaft", ""])] } };
  const older = (status: string) => ({ ...inModule, ...says("Left Shaft", status) });
  assert.deepEqual(faultsOf(older("ERROR"), older("OK"), robot(PIECES, older("OK"))), [
    "changed Shaft <1>",
  ]);
  assert.deepEqual(faultsOf({ states: { Held: { inactive: null } } }), ["not-said"]);
  const listed = listOf({ features: [PIVOT, HELD] });
  const asMate = listed.map((one) => ({ ...one, btType: "BTMMate-64" }));
  assert.deepEqual(faultsOf({ list: { features: asMate } }), ["not-said"]);
});

it("does not take a part in a module for the new one because they share an id", () => {
  const instances = [{ id: "Brace", name: "Inner <1>", type: "Part", suppressed: false }];
  const turn = mate("Turn", "REVOLUTE", ["Brace", ""]);
  const names = ["Frame", "Arm", "Left", "Left Brace"];
  const made = { module: { instances, features: [turn] } };
  const groups = [{ id: "Held", members: ["Brace", "Frame"] as const }];
  const { faults } = checkHolds({
    start: robot(names, made),
    before: robot([...names, "Brace"], made),
    after: robot([...names, "Brace"], { ...made, features: [PIVOT, HELD] }),
    inserted: ["Brace"],
    edited: [STUDIO],
    renamed: [],
    groups,
  });
  assert.deepEqual(faults, []);
});

it("stops when the same send broke, locked or changed anything before the hold", () => {
  const ratio = (relationRatio: number) => ({
    id: "Gear",
    featureType: "mateRelation",
    suppressed: false,
    status: "OK",
    featureData: { name: "Gear", relationType: "GEAR", relationRatio, mates: [] },
  });
  const pattern = {
    id: "P",
    name: "Pattern",
    suppressed: false,
    status: "OK",
    seedToPatternInstances: {},
  };
  const studio = { id: "S", name: "Studio", suppressed: false, status: "OK", children: [] };
  const from: Made = {
    module: { features: [ratio(1)] },
    root: { patterns: [pattern], parametricInstances: [studio] },
  };
  const both = (made: Made) =>
    faultsOf({ ...from, ...made }, { ...from, ...made }, robot(PIECES, from));
  assert.deepEqual(both({}), []);
  assert.deepEqual(both({ occurrence: { Arm: { mateStatuses: { Pivot: "ERROR" } } } }), [
    "changed Arm <1>",
  ]);
  assert.deepEqual(both({ occurrence: { Arm: { mateStatuses: { Pivot: "OK" } } } }), []);
  assert.deepEqual(both({ instance: { Arm: { errorStatus: "ERROR" } } }), ["changed Arm <1>"]);
  assert.deepEqual(both({ module: { ...from.module, isRigid: false } }), ["changed Left <1>"]);
  assert.deepEqual(both({ root: { ...from.root, patterns: [{ ...pattern, status: "ERROR" }] } }), [
    "changed Pattern",
  ]);
  assert.deepEqual(
    both({ root: { ...from.root, parametricInstances: [{ ...studio, suppressed: true }] } }),
    ["changed Studio"],
  );
  assert.deepEqual(both({ root: { ...from.root, fullConfiguration: "Length=2" } }), [
    "changed the assembly",
  ]);
  // Smaller than any distance that counts, and still another ratio.
  assert.deepEqual(both({ module: { features: [ratio(1 + 5e-8)] } }), ["changed Gear"]);
});

it("stops when the hold mends or renames something, which it was not asked to", () => {
  const broken = { ...PIVOT, status: "ERROR" };
  const pattern = {
    id: "P",
    name: "Pattern",
    suppressed: false,
    status: "ERROR",
    seedToPatternInstances: {},
  };
  const from: Made = { features: [broken], root: { patterns: [pattern] } };
  const same: Made = { features: [broken, HELD], root: { patterns: [pattern] } };
  const start = robot(PIECES, from);
  assert.deepEqual(faultsOf(same, from, start), []);
  const inList = { states: { Pivot: { featureStatus: "OK" } } };
  assert.deepEqual(faultsOf({ ...same, ...inList }, from, start), ["changed Pivot"]);
  const inBoth = { states: { Pivot: { featureStatus: "ERROR" } } };
  assert.deepEqual(
    faultsOf({ ...same, ...inBoth, features: [PIVOT, HELD] }, { ...from, ...inBoth }, start),
    ["changed Pivot"],
  );
  const mended = { root: { patterns: [{ ...pattern, status: "OK" }] } };
  assert.deepEqual(faultsOf({ ...same, ...mended }, from, start), ["changed Pattern"]);
  assert.deepEqual(faultsOf({ ...same, instance: { Arm: { name: "Other <1>" } } }, from, start), [
    "changed Arm <1>",
  ]);
});

it("stops when a pick of a mate is lost", () => {
  const picks = (deterministicIds: ReadonlyArray<string>) => ({
    parameters: {
      Pivot: [{ parameterId: "originQuery", queries: [{ queryString: "", deterministicIds }] }],
    },
  });
  assert.deepEqual(faultsOf(picks([]), picks(["JHD"]), robot(PIECES, picks(["JHD"]))), [
    "changed Pivot",
  ]);
  // Also beside a query, which says what is meant and not that it was found.
  const found = (deterministicIds: ReadonlyArray<string>) => ({
    parameters: { Pivot: [{ queries: [{ queryString: "query=q;", deterministicIds }] }] },
  });
  for (const now of [[], ["JHH"]])
    assert.deepEqual(faultsOf(found(now), found(["JHD"]), robot(PIECES, found(["JHD"]))), [
      "changed Pivot",
    ]);
});

it("lets a mate sit elsewhere on a part that changed, but not nowhere", () => {
  const at = (origin: ReadonlyArray<number> | null) => ({
    ...PIVOT,
    featureData: {
      ...PIVOT.featureData,
      matedEntities: ["Arm", "Frame"].map((path) => ({
        matedOccurrence: [path],
        ...(origin && { matedCS: { ...CS, origin } }),
      })),
    },
  });
  const sent = (origin: ReadonlyArray<number> | null) =>
    faultsOf(
      { features: [at(origin), HELD] },
      { features: [at(origin)] },
      robot(PIECES, { features: [at([0, 0, 0])] }),
    );
  assert.deepEqual(sent([0, 0, 0.01]), []);
  assert.deepEqual(sent(null), ["changed Pivot"]);
  assert.deepEqual(sent([0, 0]), ["changed Pivot"]);
  // The hold alone moves nothing on a part.
  assert.deepEqual(
    faultsOf(
      { features: [at([0, 0, 0.01]), HELD] },
      { features: [at([0, 0, 0])] },
      robot(PIECES, { features: [at([0, 0, 0])] }),
    ),
    ["changed Pivot"],
  );
});

it("compares what is off too, and the connectors that parts bring along", () => {
  const isOff = (x: number) => ({
    instance: { Arm: { suppressed: true } },
    at: { Arm: rowsAt(x) },
  });
  assert.deepEqual(faultsOf(isOff(2), isOff(1), robot(PIECES, isOff(1))), ["moved Arm <1>"]);
  const part = {
    documentId: DOCUMENT,
    elementId: STUDIO,
    fullConfiguration: "default",
    partId: "JHD",
  };
  const lost = { definition: { parts: [{ ...part, documentMicroversion: id("3") }] } };
  assert.deepEqual(faultsOf(lost), ["changed part JHD"]);
});

it("does not mind that an assembly is less stiff while a new part is loose on it", () => {
  const stiff = { root: { isRigid: true } };
  const loose = { root: { isRigid: false } };
  assert.deepEqual(faultsOf(stiff, loose, robot(PIECES, stiff)), []);
  assert.deepEqual(faultsOf(stiff, stiff, robot(PIECES, stiff)), []);
  for (const [first, then, last] of [
    // Held, and still less stiff than before.
    [stiff, loose, loose],
    [loose, loose, stiff],
    [loose, stiff, stiff],
    [loose, stiff, loose],
    [stiff, stiff, loose],
  ] as const)
    assert.deepEqual(faultsOf(last, then, robot(PIECES, first)), ["changed the assembly"]);
  const names = [...WITH, "Strut"];
  const both = checkHolds({
    start: robot(PIECES, stiff),
    before: robot(names, loose),
    after: robot(names, { ...loose, features: [PIVOT, HELD] }),
    inserted: ["Brace", "Strut"],
    edited: [STUDIO],
    renamed: [],
    groups: [{ id: "Held", members: ["Brace", "Frame"] }],
  });
  assert.deepEqual(both.faults, []);
});

it("names each of two pieces that are called the same", () => {
  const fixed = { occurrence: { "Left Shaft": { fixed: true }, "Right Shaft": { fixed: true } } };
  assert.deepEqual(faultsOf(fixed), ["changed Shaft <1>", "changed Shaft <1>"]);
});

it("stops when there is a place that nothing says anything about", () => {
  const extra = robot([...WITH, "Right Extra"], { features: [PIVOT, HELD] });
  const { faults } = checkHolds({
    start,
    before: robot(WITH),
    after: extra,
    inserted: ["Brace"],
    edited: [STUDIO],
    renamed: [],
    groups: [],
  });
  assert.deepEqual(faults, [{ _tag: "not-said", what: "what is at every place" }]);
});

it("stops when Onshape left something out, which could hide anything", () => {
  const NOT_SAID = ["not-said"];
  for (const missing of [
    { at: { Arm: null } },
    { at: { Arm: rowsAt(1).slice(1) } },
    { at: { "Left Shaft": rowsAt(1).with(3, Number.NaN) } },
    { without: ["Left Shaft"] },
    { root: { features: null } },
    { root: { patterns: null } },
    { module: { features: null } },
    { module: { elementId: id("9") } },
    { list: { isComplete: false } },
    { list: { microversionSkew: true } },
    { list: { sourceMicroversion: id("8") } },
    { list: { features: null } },
    { list: { featureStates: null } },
    // Which of them it is could not be told, or one could hide the other.
    { list: { features: [] } },
    { list: { featureStates: {} } },
    { features: [PIVOT, PIVOT] },
    { features: [{ ...PIVOT, id: "" }] },
    { features: [{ ...PIVOT, status: null }], states: { Pivot: { featureStatus: null } } },
    { module: { features: [mate("", "REVOLUTE", ["Shaft", ""])] } },
    { module: { features: [{ ...mate("Turn", "REVOLUTE", ["Shaft", ""]), status: "UNKNOWN" }] } },
    { module: { parametricInstances: null } },
    { list: { sourceMicroversion: "" }, root: { documentMicroversion: "" } },
    { at: { Arm: rowsAt(1).with(15, 0) } },
    { at: { Arm: rowsAt(1).with(0, 2) } },
    { at: { Arm: [...rowsAt(1), null] as never } },
    { list: { features: [], featureStates: {} } },
    { list: { microversionSkew: null } },
    { states: { Pivot: { featureStatus: null } } },
    { states: { Pivot: { inactive: null } } },
    { occurrence: { Arm: { fixed: null } } },
    { root: { isRigid: null } },
    { definition: { parts: null } },
    { instance: { Arm: { suppressed: null } } },
    { instance: { Left: { suppressed: null }, Right: { suppressed: null } } },
    { root: { patterns: [{ id: "P", suppressed: false, status: "OK" }] } },
    {
      root: { patterns: [{ id: "P", suppressed: false, status: "", seedToPatternInstances: {} }] },
    },
    { list: { features: listOf({}).map((one) => ({ ...one, parameters: null })) } },
    // A mate that only a part speaks of, and a group of nobody knows what.
    { features: [], occurrence: { Arm: { mateStatuses: { Pivot: "OK" } } } },
    { features: [group("Old", [])], parameters: { Old: [] } },
    // One that is off can do without a place, and not with half of one.
    { instance: { Arm: { suppressed: true } }, at: { Arm: null } },
  ] satisfies ReadonlyArray<Made>) {
    // Missing in both would compare as equal.
    assert.deepEqual([...new Set(faultsOf(missing, missing))], NOT_SAID, JSON.stringify(missing));
    assert.include(
      check({}, {}, robot(PIECES, missing)).faults.map(({ _tag }) => _tag),
      "not-said",
      JSON.stringify(missing),
    );
  }
});

it("asks of every new part whether it is there and loose, also of one that nothing holds", () => {
  const names = [...WITH, "Strut"];
  const stiff = { root: { isRigid: true } };
  const loose = { root: { isRigid: false } };
  const both = (last: Made, then: Made = loose, inserted = ["Brace", "Strut"]) =>
    wordsOf(
      checkHolds({
        start: robot(PIECES, stiff),
        before: robot(names, then),
        after: robot(names, { ...last, features: [PIVOT, HELD] }),
        inserted,

        edited: [STUDIO],
        renamed: [],
        groups: [{ id: "Held", members: ["Brace", "Frame"] }],
      }),
    );
  assert.deepEqual(both(loose), []);
  const fixed = { ...loose, occurrence: { Strut: { fixed: true } } };
  assert.deepEqual(both(fixed, fixed), ["not-loose Strut <1>"]);
  assert.include(both(loose, loose, ["Brace", "Strut", "Nobody"]), "not-loose Nobody");
  // One is loose still, so the whole cannot be stiff again.
  assert.deepEqual(both(stiff), ["changed the assembly"]);
});

it("reads who is in the group in every way that onshape can say it", () => {
  const FAULT = ["not-said"];
  const [pair] = pairOf(HELD) as [JsonObject];
  const [brace, frame] = [{ path: ["Brace"] }, { path: ["Frame"] }];
  const said = (parameter: JsonObject) =>
    faultsOf({ parameters: { Held: [{ ...pair, ...parameter }] } });
  assert.deepEqual(said({ occurrences: [brace, frame] }), []);
  assert.deepEqual(said({ occurrences: [brace, frame, { path: ["Arm"] }] }), FAULT);
  assert.deepEqual(said({ occurrences: [brace] }), FAULT);
  const inQuery = (path: string) => ({
    queries: [brace, { ...frame, occurrence: { path: [path], tailInstanceId: path } }],
  });
  assert.deepEqual(said(inQuery("Frame")), []);
  assert.deepEqual(said(inQuery("Arm")), FAULT);
  const twice = { parameters: { Held: [pair, pair] } };
  assert.deepEqual(faultsOf(twice), FAULT);
});

it("holds only to a part that onshape lists as one", () => {
  const always = (made: Made) =>
    faultsOf(made, { features: [PIVOT], ...made }, robot(PIECES, made));
  assert.deepEqual(always({ instance: { Frame: { partId: "NO_SUCH_PART" } } }), ["not-said"]);
  assert.include(always({ definition: { parts: [] } }), "not-said");
});

it("compares what is in a module that is off, and whatever else is in the answers", () => {
  const off = { Left: { suppressed: true }, Right: { suppressed: true } };
  const without = ["Left", "Left Shaft", "Right", "Right Shaft"];
  const inside = (more: JsonObject): Made => ({ instance: off, without, module: more });
  const now = (more: JsonObject) => faultsOf(inside(more), inside({}), robot(PIECES, inside({})));
  assert.deepEqual(now({}), []);
  assert.lengthOf(now({ isRigid: false }), 1);
  assert.lengthOf(now({ features: [mate("Turn", "REVOLUTE", ["Shaft", ""])] }), 1);
  const more = { definition: { partStudioFeatures: [{ featureId: "Sketch" }] } };
  assert.deepEqual(faultsOf({}, more, robot(PIECES, more)), ["changed the assembly"]);
  const list = { list: { serializationVersion: "1.2.20" } };
  assert.deepEqual(faultsOf(list), ["changed the assembly"]);
});

it("knows a frame by either of its spellings, and none that has no axes", () => {
  const connector = (mateConnectorCS: JsonObject) => ({
    id: "C",
    featureType: "mateConnector",
    suppressed: false,
    status: "OK",
    featureData: { name: "Connector", occurrence: ["Arm"], mateConnectorCS },
  });
  const spelled = {
    origin: [0, 0, 0],
    getxAxis: [1, 0, 0],
    getyAxis: [0, 1, 0],
    getzAxis: [0, 0, 1],
  };
  const sent = (frame: JsonObject) =>
    faultsOf(
      { features: [PIVOT, connector(frame), HELD] },
      { features: [PIVOT, connector(frame)] },
      robot(PIECES, { features: [PIVOT, connector(spelled)] }),
    );
  assert.deepEqual(sent({ ...spelled, origin: [0, 0, 0.01] }), []);
  assert.deepEqual(sent({}), ["changed Connector"]);
  assert.deepEqual(sent({ ...spelled, getzAxis: [0, 0, 0] }), ["changed Connector"]);
  assert.deepEqual(sent({ ...spelled, getzAxis: [1, 0, 0] }), ["changed Connector"]);
});

/** Every way to change or leave out one value, each with where it is. */
const changesOf = (
  value: Json,
  path: ReadonlyArray<string> = [],
): ReadonlyArray<{ readonly path: string; readonly value: Json }> => {
  const at = path.join(".");
  if (Array.isArray(value)) {
    const items: ReadonlyArray<Json> = value;
    return items.flatMap((one, index) => [
      { path: `${at}.${index} left out`, value: items.toSpliced(index, 1) },
      ...changesOf(one, [...path, `${index}`]).map((change) => ({
        ...change,
        value: items.with(index, change.value),
      })),
    ]);
  }
  if (typeof value === "object" && value !== null) {
    const whole = value as JsonObject;
    const ofEach = Object.entries(whole).flatMap(([key, one]) => [
      {
        path: `${at}.${key} left out`,
        value: Object.fromEntries(Object.entries(whole).filter(([other]) => other !== key)),
      },
      ...changesOf(one, [...path, key]).map((change) => ({
        ...change,
        value: { ...whole, [key]: change.value },
      })),
    ]);
    return [{ path: `${at}.unheardOf`, value: { ...whole, unheardOf: "Arm" } }, ...ofEach];
  }
  const other =
    typeof value === "number" ? value + 0.5 : typeof value === "boolean" ? !value : `${value}x`;
  return [{ path: at, value: other }];
};
const RICH: Made = {
  root: {
    patterns: [
      {
        id: "P",
        name: "Pattern",
        suppressed: false,
        status: "OK",
        seedToPatternInstances: { Left: ["Right"] },
      },
    ],
    parametricInstances: [
      { id: "S", name: "Studio", suppressed: false, status: "OK", children: [] },
    ],
  },
  module: { features: [mate("Turn", "REVOLUTE", ["Shaft", ""])] },
  occurrence: { Arm: { mateStatuses: { Pivot: "OK" } } },
  parameters: {
    Pivot: [
      {
        parameterId: "limitAxialZMax",
        expression: "90 deg",
        queries: [{ queryString: "q", deterministicIds: ["JHD"] }],
      },
    ],
  },
  definition: { partStudioFeatures: [{ featureId: "Sketch", featureType: "sketch" }] },
};
const rich = (names: ReadonlyArray<string>, made: Made = {}) => robot(names, { ...RICH, ...made });
const quiet = (path: string, ...allowed: ReadonlyArray<RegExp>) =>
  [
    /\.metadataHref( left out)?$/,
    /\.nodeId( left out)?$/,
    // Of one that says nothing of its mates it is null, which is the same as none.
    /\.occurrences\.\d\.mateStatuses left out$/,
    ...allowed,
  ].some((one) => one.test(path));

it("stops for every single value that the hold changes or takes away", () => {
  const [start, before, after] = [
    rich(PIECES),
    rich(WITH),
    rich(WITH, { features: [PIVOT, HELD] }),
  ];
  const faults = (last: RobotRead) =>
    checkHolds({
      start,
      before,
      after: last,
      inserted: ["Brace"],

      edited: [STUDIO],
      renamed: [],
      groups: [{ id: "Held", members: ["Brace", "Frame"] }],
    }).faults;
  assert.deepEqual(faults(after), []);
  const passed: Array<string> = [];
  let count = 0;
  for (const which of ["definition", "list"] as const)
    for (const { path, value } of changesOf(after[which])) {
      count += 1;
      if (faults({ ...after, [which]: value } as RobotRead).length === 0) passed.push(path);
    }
  assert.isAbove(count, 500);
  assert.deepEqual(
    passed.filter(
      (path) =>
        !quiet(
          path,
          // What the new group is called, and what else it says of itself.
          /^features\.1\.(name|parameters\.0\.parameterId)( left out)?$/,
          /^rootAssembly\.features\.1\.featureData(\.name)?( left out)?$/,
          /^rootAssembly\.features\.1\.featureData\.occurrences left out$/,
          // Real Onshape has it only in the list.
          /^rootAssembly\.features\.1\.status left out$/,
          // Of the user's own document, which every write gives another one.
          /\.documentMicroversion( left out)?$/,
        ),
    ),
    [],
  );
});

it("stops for every single value that the rest of the send changes, but for what a part's change does", () => {
  const start = rich(PIECES);
  const [before, after] = [rich(WITH), rich(WITH, { features: [PIVOT, HELD] })];
  const passed: Array<string> = [];
  const moved = new Set<string>();
  for (const which of ["definition", "list"] as const) {
    // The same change in both, by where it is, because the last one has a mate more.
    const inAfter = new Map(changesOf(after[which]).map((one) => [one.path, one.value]));
    for (const { path, value } of changesOf(before[which])) {
      const later = inAfter.get(path);
      if (later === undefined) continue;
      const result = checkHolds({
        start,
        before: { ...before, [which]: value } as RobotRead,
        after: { ...after, [which]: later } as RobotRead,
        inserted: ["Brace"],

        edited: [STUDIO],
        renamed: [],
        groups: [{ id: "Held", members: ["Brace", "Frame"] }],
      });
      if (result.faults.length > 0) continue;
      passed.push(path);
      if (result.moved.length > 0) moved.add(path);
    }
  }
  const isPlace = /^rootAssembly\.occurrences\.\d\.transform\.(3|7|11)$/;
  // The user sees every one of those, but for where the new part itself is.
  assert.deepEqual(
    passed.filter((path) => isPlace.test(path) && !moved.has(path) && !path.includes(".6.")),
    [],
  );
  assert.deepEqual(
    passed.filter(
      (path) =>
        !quiet(
          path,
          isPlace,
          /\.documentMicroversion( left out)?$/,
          // A copy is called after its part.
          /\.instances\.\d\.name$/,
          // All about the new part.
          /^rootAssembly\.(instances\.4|occurrences\.6)\./,
          /^parts\./,
        ),
    ),
    [],
  );
});

it("reads every way to name a member, and takes none that names another or the origin", () => {
  const [pair] = pairOf(HELD) as [JsonObject];
  const [brace, frame] = [{ path: ["Brace"] }, { path: ["Frame"] }];
  const listed = (parameter: JsonObject) =>
    faultsOf({ parameters: { Held: [{ ...pair, ...parameter }] } });
  assert.deepEqual(listed({ occurrences: [brace, frame] }), []);
  for (const wrong of [
    { occurrences: [brace, frame, { path: [], rootOccurrence: true }] },
    { occurrences: [brace, { ...frame, rootOccurrence: true }] },
    // Each of them is one of the two, and not of the same.
    { queries: [brace, { ...frame, occurrence: { path: ["Brace"] } }] },
    { queries: [brace, { ...frame, queryPath: ["Brace"] }] },
    { queries: [brace, { ...frame, occurrence: { path: ["Frame"], headInstanceId: "Brace" } }] },
    { queries: [brace, { ...frame, fullPathAsString: "Brace" }] },
    { occurrences: { path: [], rootOccurrence: true } },
    { queries: [brace, { ...frame, occurrence: [] }] },
    { queries: [brace, frame, {}] },
    {
      queries: [
        brace,
        { ...frame, query: { btType: "BTMIndividualOccurrenceQuery-626", path: ["Arm"] } },
      ],
    },
    { queries: [brace, { ...frame, query: { query: { path: [], rootOccurrence: true } } }] },
    { queries: [brace, { ...frame, fullPathAsString: "Frame2" }] },
    { queries: [brace, { ...frame, query: [[{ path: [], rootOccurrence: true }]] }] },
    // Only half a name.
    { queries: [{ headInstanceId: "Brace" }, { headInstanceId: "Frame" }] },
  ])
    assert.deepEqual(listed(wrong), ["not-said"], JSON.stringify(wrong));
  const occurrences = [["Brace"], ["Frame"], []].map((occurrence) => ({ occurrence }));
  const isRoot = occurrences.slice(0, 2).map((one) => ({ ...one, rootOccurrence: true }));
  assert.deepEqual(
    faultsOf({
      features: [PIVOT, { ...HELD, featureData: { name: "Held", occurrences: isRoot } }],
      parameters: { Held: [pair] },
    }),
    ["not-said"],
  );
  const matedEntities = [["Brace"], []].map((matedOccurrence) => ({ matedOccurrence }));
  const isMated = { ...HELD, featureData: { ...HELD.featureData, matedEntities } };
  assert.deepEqual(faultsOf({ features: [PIVOT, isMated], parameters: { Held: [pair] } }), [
    "not-said",
  ]);
  const twice = [["Frame"], ["Frame"]].map((matedOccurrence) => ({ matedOccurrence }));
  const isTwice = { ...HELD, featureData: { ...HELD.featureData, matedEntities: twice } };
  assert.deepEqual(faultsOf({ features: [PIVOT, isTwice], parameters: { Held: [pair] } }), [
    "not-said",
  ]);
  const withOrigin = { ...HELD, featureData: { name: "Held", occurrences } };
  assert.deepEqual(faultsOf({ features: [PIVOT, withOrigin], parameters: { Held: [pair] } }), [
    "not-said",
  ]);
});

it("does not hold to a part whose group cannot be read, or that says it is in one", () => {
  const old = { ...group("Old", ["Arm"]), featureData: { name: "Old" } };
  const always = (queries: ReadonlyArray<JsonObject>, says: JsonObject = {}) => {
    const made: Made = {
      features: [old],
      parameters: { Old: [{ parameterId: "occurrencesQuery", queries }] },
      occurrence: { Frame: { mateStatuses: says } },
    };
    return faultsOf({ ...made, features: [old, HELD] }, made, robot(PIECES, made));
  };
  assert.deepEqual(always([{ path: ["Arm"] }]), []);
  assert.deepEqual(always([{}]), ["not-said"]);
  assert.deepEqual(always([{ path: ["Arm"] }], { Old: "OK" }), ["not-held Brace <1>"]);
  const query = { btType: "BTMIndividualOccurrenceQuery-626", path: ["Frame"] };
  assert.deepEqual(always([{ path: ["Arm"], query }]), ["not-said"]);
  assert.deepEqual(always([{ path: ["Arm"], unheardOf: "Frame" }]), ["not-held Brace <1>"]);
});

it("tells the open assembly from one deep in a module that is off", () => {
  const inner = { ...assemblyOf(id("9")), instances: [], isRigid: true };
  const outer = [
    { id: "Inner", name: "Inner <1>", type: "Assembly", suppressed: false, ...assemblyOf(id("9")) },
  ];
  const off = { Left: { suppressed: true }, Right: { suppressed: true } };
  const made = (isRigid: boolean): Made => ({
    instance: off,
    without: ["Left", "Left Shaft", "Right", "Right Shaft"],
    module: { instances: outer },
    groups: [{ ...inner, isRigid }],
  });
  const stiff = { root: { isRigid: true } };
  const loose = { root: { isRigid: false } };
  const check = (last: boolean) =>
    faultsOf(
      { ...made(last), ...stiff },
      { ...made(true), ...loose },
      robot(PIECES, { ...made(true), ...stiff }),
    );
  assert.deepEqual(check(true), []);
  assert.lengthOf(check(false), 1);
});

it("lets only the origin of a mate move, and only on a part that the send changes", () => {
  const at = (frame: JsonObject): Made => ({
    features: [
      {
        ...PIVOT,
        featureData: {
          ...PIVOT.featureData,
          matedEntities: [
            { matedOccurrence: ["Arm"], matedCS: frame },
            { matedOccurrence: ["Frame"], matedCS: CS },
          ],
        },
      },
    ],
  });
  const sent = (frame: JsonObject, edited = [STUDIO], from: JsonObject = { ...CS, more: 1 }) => {
    const before = at(frame);
    return wordsOf(
      checkHolds({
        start: robot(PIECES, at(from)),
        before: robot(WITH, before),
        after: robot(WITH, { features: [...before.features!, HELD] }),
        inserted: ["Brace"],
        groups: [{ id: "Held", members: ["Brace", "Frame"] }],
        edited,
        renamed: [],
      }),
    );
  };
  const moved = { ...CS, more: 1, origin: [0, 0, 0.01] };
  assert.deepEqual(sent(moved), []);
  assert.deepEqual(sent(moved, []), ["changed Pivot"]);
  assert.deepEqual(sent({ ...moved, more: 2 }), ["changed Pivot"]);
  assert.deepEqual(sent({ ...moved, more: 1 + 5e-8 }), ["changed Pivot"]);
  assert.deepEqual(sent({ ...moved, zAxis: [0, 0, -1] }), ["changed Pivot"]);
  const noAxes = { origin: [0, 0, 0] };
  assert.deepEqual(sent({ origin: [0, 0, 1] }, [STUDIO], noAxes), ["changed Pivot"]);
  assert.deepEqual(sent({ ...moved, origin: null }), ["changed Pivot"]);
});

it("excuses nothing in a module that is off everywhere, whatever its parts are called", () => {
  const inside = (origin: ReadonlyArray<number>) =>
    ({
      ...assemblyOf(id("9")),
      isRigid: true,
      instances: [
        {
          id: "Arm",
          name: "Inner arm <1>",
          type: "Part",
          partId: "JHD",
          suppressed: false,
          ...assemblyOf(id("7")),
        },
      ],
      features: [
        {
          ...mate("Inner mate", "REVOLUTE", ["Arm", ""]),
          featureData: {
            name: "Inner mate",
            mateType: "REVOLUTE",
            matedEntities: [{ matedOccurrence: ["Arm"], matedCS: { ...CS, origin } }],
          },
        },
      ],
    }) satisfies JsonObject;
  const made = (origin: ReadonlyArray<number>): Made => ({
    instance: { Left: { suppressed: true }, Right: { suppressed: true } },
    without: ["Left", "Left Shaft", "Right", "Right Shaft"],
    module: {
      instances: [
        {
          id: "Inner",
          name: "Inner <1>",
          type: "Assembly",
          suppressed: false,
          ...assemblyOf(id("9")),
        },
      ],
    },
    groups: [inside(origin)],
    definition: {
      parts: [STUDIO, id("7")].map((elementId) => ({
        documentId: DOCUMENT,
        elementId,
        fullConfiguration: "default",
        partId: "JHD",
      })),
    },
  });
  const [was, is] = [made([0, 0, 0]), made([0, 0, 1])];
  assert.deepEqual(faultsOf(was, was, robot(PIECES, was)), []);
  assert.deepEqual(faultsOf(is, is, robot(PIECES, was)), ["changed Inner mate"]);
});

it("compares what it cannot read as it is", () => {
  const odd = (featureData: Json) => ({
    id: "Odd",
    featureType: "somethingNew",
    suppressed: false,
    status: "OK",
    featureData,
  });
  const made = (data: Json): Made => ({ features: [PIVOT, odd(data)] });
  const sent = (data: Json) =>
    faultsOf({ features: [PIVOT, odd(data), HELD] }, made(data), robot(PIECES, made(["Frame"])));
  assert.deepEqual(sent(["Frame"]), []);
  assert.deepEqual(sent(["Arm"]), ["changed Odd"]);
});

it("does not mix up mates of one id with different owners", () => {
  // The module has a mate of the id that the new group gets, and a part at the top speaks of one.
  const made: Made = {
    module: { features: [mate("Held", "FASTENED", ["Shaft", ""])] },
    occurrence: { Frame: { mateStatuses: { Held: "ERROR" } } },
  };
  assert.deepEqual(faultsOf({ module: made.module! }, made, robot(PIECES, made)), ["not-said"]);
  const listed = listOf({ features: [PIVOT, HELD] });
  const twin = { ...listed[0]!, featureId: "|Held" };
  assert.include(faultsOf({ list: { features: [...listed, twin] }, states: {} }), "not-said");
});

it("looks at versions, names and parts of what the send does not change", () => {
  const other = { documentId: id("e"), documentMicroversion: id("5") };
  const foreign = (documentMicroversion: string): Made => ({
    instance: { Arm: { ...other, documentMicroversion } },
    definition: {
      parts: [
        { documentId: DOCUMENT, elementId: STUDIO, fullConfiguration: "default", partId: "JHD" },
        {
          ...other,
          documentMicroversion,
          elementId: STUDIO,
          fullConfiguration: "default",
          partId: "JHD",
        },
      ],
    },
  });
  const same = foreign(id("5"));
  assert.deepEqual(faultsOf(same, same, robot(PIECES, same)), []);
  const newer = foreign(id("6"));
  assert.include(faultsOf(newer, newer, robot(PIECES, same)), "changed Arm <1>");
  const named: Made = { instance: { Arm: { name: "Long arm <1>" } } };
  const by = (renamed: ReadonlyArray<{ readonly elementId: string; readonly partId: string }>) =>
    wordsOf(
      checkHolds({
        start,
        before: robot(WITH, named),
        after: robot(WITH, { ...named, features: [PIVOT, HELD] }),
        inserted: ["Brace"],
        groups: [{ id: "Held", members: ["Brace", "Frame"] }],
        edited: [STUDIO],
        renamed,
      }),
    );
  assert.deepEqual(by([{ elementId: STUDIO, partId: "JHD" }]), []);
  assert.deepEqual(by([{ elementId: STUDIO, partId: "JHH" }]), ["changed Arm <1>"]);
  assert.deepEqual(by([]), ["changed Arm <1>"]);
  const lost: Made = { definition: { parts: [] } };
  assert.include(faultsOf(lost, lost), "not-said");
});

it("takes an id for an id, whatever field it is called like", () => {
  const pattern = { id: "P", name: "Pattern", suppressed: false, status: "OK" };
  const made = (seeds: JsonObject): Made => ({
    root: { patterns: [{ ...pattern, seedToPatternInstances: seeds }] },
  });
  assert.include(
    faultsOf(made({ metadataHref: ["Arm"] }), made({}), robot(PIECES, made({}))),
    "changed Pattern",
  );
  const old = mate("nodeId", "FASTENED", ["Arm", "Frame"]);
  const says = (status: string): Made => ({
    features: [old],
    occurrence: { Arm: { mateStatuses: { nodeId: status } } },
  });
  assert.include(
    faultsOf({ ...says("ERROR"), features: [old, HELD] }, says("OK"), robot(PIECES, says("ERROR"))),
    "changed Arm <1>",
  );
});

it("takes what somebody called a group for a name, and measures how far a mate's place went", () => {
  const called: Made = { features: [PIVOT, group("Old", ["Arm", "Left"])] };
  const [, old] = called.features!;
  const made: Made = {
    features: [
      PIVOT,
      { ...old!, featureData: { ...(old!["featureData"] as JsonObject), name: "Frame" } },
    ],
  };
  assert.deepEqual(
    faultsOf({ features: [...made.features!, HELD] }, made, robot(PIECES, made)),
    [],
  );
  const placed = (by: number): Made => {
    const origin = [by, by, by];
    const matedEntities = [{ matedOccurrence: ["Arm"], matedCS: { ...CS, origin } }];
    return { features: [{ ...PIVOT, featureData: { ...PIVOT.featureData, matedEntities } }] };
  };
  const from = robot(PIECES, placed(0));
  const after = (by: number) =>
    faultsOf({ features: [...placed(by).features!, HELD] }, placed(0), from);
  assert.deepEqual(after(4e-8), []);
  assert.deepEqual(after(9e-8), ["changed Pivot"]);
});

it("lets others have groups with parts inside a module, and never makes one", () => {
  const old: Made = { features: [PIVOT, group("Old", ["Left Shaft", "Arm"])] };
  const from = robot(PIECES, old);
  assert.deepEqual(faultsOf({ features: [...old.features!, HELD] }, old, from), []);
  const deep = group("Held", ["Brace", "Left Shaft"]);
  assert.include(faultsOf({ features: [PIVOT, deep] }), "not-held Brace <1>");
});

it("knows a robot again, and only when nothing of it is said otherwise", () => {
  const held: Made = { features: [PIVOT, HELD] };
  const seen = fingerprintOf(robot(WITH, held));
  assert.strictEqual(fingerprintOf(robot(WITH, held)), seen);
  assert.notStrictEqual(fingerprintOf(robot(WITH, { ...held, at: { Arm: rowsAt(1.2) } })), seen);
  assert.notStrictEqual(fingerprintOf(robot(WITH)), seen);
  assert.isNull(fingerprintOf(robot(WITH, { ...held, list: { isComplete: false } })));
});

/**
 * From real Onshape, with other ids: an assembly with a limited revolute mate, a group and a module twice, whose two
 * parts turn on each other. Three new parts are held to a loose, a fixed and a turning one, and merged after a
 * teammate has added a mate to main, which moved a part.
 */
const { made } = recorded;
const held = (after: RobotRead = recorded.after, before: RobotRead = recorded.before) =>
  checkHolds({
    start: recorded.start,
    before,
    after,
    inserted: made.ids,
    groups: made.groups as unknown as Parameters<typeof checkHolds>[0]["groups"],
    edited: [],
    renamed: [],
  });

it("lets through what real Onshape says of three held parts", () => {
  assert.deepEqual(
    checkHoldable({
      start: recorded.start,
      before: recorded.before,
      inserted: made.ids,
      holds: made.groups.map(({ members: [added, target] }) => [added!, target!] as const),
    }),
    [],
  );
  assert.deepEqual(held(), { faults: [], moved: [] });
  assert.isNotNull(fingerprintOf(recorded.after));
  assert.isTrue(isSameRobot(recorded.after, recorded.after));
  assert.isFalse(isSameRobot(recorded.after, recorded.main));
});

type Path = ReadonlyArray<string | number>;
/** Every single value in it, with the path to it. */
const valuesIn = (value: unknown, path: Path = []): ReadonlyArray<readonly [Path, unknown]> =>
  typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, one]) => valuesIn(one, [...path, key]))
    : [[path, value]];
const changedAt = (value: unknown, [key, ...rest]: Path, to: unknown): unknown =>
  key === undefined
    ? to
    : Array.isArray(value)
      ? value.with(Number(key), changedAt(value[Number(key)], rest, to))
      : {
          ...(value as object),
          [key]: changedAt((value as Record<string | number, unknown>)[key], rest, to),
        };

it("notices every value of the real answers that says something else after the hold", () => {
  const isNew = new Set(made.groups.map(({ id }) => id));
  /** All that is said of the three groups themselves, which other tests look at. */
  const isOfNew = (path: Path) => {
    const things = path[0] === "list" ? recorded.after.list.features : null;
    const [thing] = [things ?? recorded.after.definition.rootAssembly.features]
      .flat()
      .filter((_, at) => path[path.indexOf("features") + 1] === String(at));
    const id = thing && ("featureId" in thing ? thing.featureId : thing.id);
    return path.some((key) => isNew.has(String(key))) || isNew.has(id ?? "");
  };
  const unseen = valuesIn(recorded.after).flatMap(([path, value]) => {
    if (isOfNew(path)) return [];
    const other =
      typeof value === "number"
        ? value + 1
        : typeof value === "boolean"
          ? !value
          : value === null
            ? "something"
            : value === "OK"
              ? "ERROR"
              : `${String(value)}x`;
    const { faults } = held(changedAt(recorded.after, path, other) as RobotRead);
    return faults.length === 0 ? path.at(-1)! : [];
  });
  // Made anew with every read.
  assert.deepEqual([...new Set(unseen)].toSorted(), ["metadataHref", "nodeId"]);
});

it("can read a real assembly with a broken mate, one that is off, and a pattern", () => {
  assert.isNotNull(fingerprintOf(broken));
  // Neither its pattern's copy nor what is in a group can hold a new part.
  const { patterns, features, instances } = broken.definition.rootAssembly;
  const [copy] = Object.values(patterns[0]!.seedToPatternInstances)[0]!;
  const inGroup = features.find(({ featureType }) => featureType === "mateGroup")!.featureData
    .occurrences![0]!.occurrence[0]!;
  const added = instances[0]!.id;
  for (const target of [copy!, inGroup])
    assert.include(
      checkHoldable({ start: broken, before: broken, inserted: [], holds: [[added, target]] }).map(
        ({ _tag }) => _tag,
      ),
      "not-held",
    );
});

it("stops when a size in the same send moves where a mate in a module sits, whose state nobody says", () => {
  const { definition } = recorded.start;
  const [module] = definition.subAssemblies;
  const partOf = module!.instances.find(({ type }) => type === "Part")!;
  const moved = (read: RobotRead) =>
    changedAt(
      read,
      [
        "definition",
        "subAssemblies",
        0,
        "features",
        0,
        "featureData",
        "matedEntities",
        0,
        "matedCS",
      ],
      { ...module!.features[0]!.featureData.matedEntities![0]!.matedCS, origin: [0.01, 0, 0.0254] },
    ) as RobotRead;
  const { faults } = checkHolds({
    start: recorded.start,
    before: moved(recorded.before),
    after: moved(recorded.after),
    inserted: made.ids,
    groups: made.groups as unknown as Parameters<typeof checkHolds>[0]["groups"],
    edited: [partOf.elementId],
    renamed: [],
  });
  assert.deepEqual(
    faults.map(({ _tag }) => _tag),
    ["changed"],
  );
});
