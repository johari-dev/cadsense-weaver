import {
  type CadAskReason,
  type CadBatchState,
  type CadFeatureProblem,
  type CadPlan,
  OnshapeFeatureId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { whyAsk } from "./whyAsk.ts";

// S2 of the one-click send: whatever a check can say, alone, must stop a merge that nobody looks at, and say why. Written as
// the list of all that `ready-to-merge` can hold, with what is no reason to ask beside it.

type Checked = Extract<CadBatchState, { readonly _tag: "ready-to-merge" }>;
const plan = {
  operations: [{ _tag: "delete-feature", featureId: OnshapeFeatureId.make("F") }],
  partLooks: [{ madeBy: OnshapeFeatureId.make("F"), nth: 0, name: "Plate" }],
  placed: { count: 2 },
} as unknown as CadPlan;
/** Everything there is, and nothing to decide. */
const clean = {
  _tag: "ready-to-merge",
  problems: [],
  shape: { _tag: "same" },
  placed: { count: 2, others: 7, changedSinceSync: [], maybeDifferent: [], alsoChanged: [] },
  looks: { count: 1, missing: [] },
} satisfies Checked;
const around = { hasNewHole: false, isBranchOwn: true, isMainNewer: false, namesOldPart: false };
const problem = (
  brokenBefore: boolean,
  status: CadFeatureProblem["status"],
  operationIndex: number | null = null,
) =>
  ({ featureId: "F", name: "Fillet", status, brokenBefore, operationIndex }) as CadFeatureProblem;
const piece = { pieceId: "p", name: "Bumper <1>", change: "moved" } as const;

it.each<[string, Partial<Checked>]>([
  ["nothing at all", {}],
  ["a feature that failed before", { problems: [problem(true, "ERROR")] }],
  ["a warning from before", { problems: [problem(true, "WARNING")] }],
  ["other studios that rebuilt", { alsoChanges: { partStudios: ["Other"], notChecked: [] } }],
  ["a shape nobody could compare", { shape: { _tag: "not-compared", reason: "out-of-time" } }],
])("goes on with %s", (_title, found) => {
  expect(whyAsk(plan, { ...clean, ...found }, around)).toBeNull();
});

it("goes on with a send of new parts alone, which has no shape to compare", () => {
  const { shape: _shape, looks: _looks, ...only } = clean;
  expect(whyAsk({ ...plan, operations: [], partLooks: [] }, only, around)).toBeNull();
});

it.each<[string, CadAskReason, object]>([
  ["a new warning or a doubt", "feature", { problems: [problem(false, "WARNING")] }],
  [
    "a feature that still fails after the change",
    "feature",
    { problems: [problem(true, "ERROR", 0)] },
  ],
  [
    "changes by others in the same Part Studio",
    "unknown",
    { shape: { _tag: "not-compared", reason: "newer-main" } },
  ],
  ["a new failure", "feature", { problems: [problem(true, "ERROR"), problem(false, "ERROR")] }],
  [
    "another shape",
    "shape-differs",
    { shape: { _tag: "differs", places: [], placeCount: 0, parts: { here: 1, onshape: 1 } } },
  ],
  ["a shape that nobody said anything about", "unknown", { shape: undefined }],
  [
    "an assembly that loses a part",
    "assembly",
    { assemblies: { lostParts: [{ assembly: "Robot", part: null, copies: 1 }], isComplete: true } },
  ],
  [
    "an assembly that could not be read",
    "assembly",
    { assemblies: { lostParts: [], isComplete: false } },
  ],
  [
    "a tab with hidden features",
    "other-tabs",
    { alsoChanges: { partStudios: ["Other"], notChecked: ["Other"] } },
  ],
  [
    "a problem from before that nobody can judge now",
    "feature",
    { problems: [problem(true, "UNKNOWN")] },
  ],
  [
    "a reason that a later version gives",
    "unknown",
    { shape: { _tag: "not-compared", reason: "something-new" } },
  ],
  ["parts that nobody looked at", "unknown", { placed: undefined }],
  ["fewer parts than were sent", "unknown", { placed: { ...clean.placed, count: 1 } }],
  [
    "parts that may look different",
    "placed-part",
    { placed: { ...clean.placed, maybeDifferent: ["Plate"] } },
  ],
  ["another part that moves", "robot", { placed: { ...clean.placed, alsoChanged: [piece] } }],
  [
    "a robot that others changed",
    "robot",
    { placed: { ...clean.placed, changedSinceSync: [piece] } },
  ],
  [
    "another part that moves with a held one",
    "robot",
    {
      placed: {
        ...clean.placed,
        held: { count: 0, moved: [{ name: "Wheel", millimeters: 2, degrees: 0 }] },
      },
    },
  ],
  [
    "a part that is held and was sent loose",
    "unknown",
    { placed: { ...clean.placed, held: { count: 1, moved: [] } } },
  ],
  ["names that nobody looked at", "look", { looks: undefined }],
  ["a name missing from the check", "look", { looks: { count: 0, missing: [] } }],
  // What a later version adds, before anybody has decided about it here.
  ["something new in the check", "unknown", { holds: [] }],
  ["something new about the parts", "unknown", { placed: { ...clean.placed, unsureHolds: [] } }],
  ["something new about the names", "look", { looks: { ...clean.looks, unsure: [] } }],
])("stops at %s", (_title, reason, found) => {
  expect(whyAsk(plan, { ...clean, ...found } as Checked, around)).toBe(reason);
});

it("stops at parts or names in the check that were not sent", () => {
  const { placed: _placed, partLooks: _looks, ...change } = plan;
  const { placed, looks, ...rest } = clean;
  expect(whyAsk(change, rest, around)).toBeNull();
  expect(whyAsk(change, { ...rest, placed }, around)).toBe("unknown");
  expect(whyAsk(change, { ...rest, looks }, around)).toBe("look");
});

it("stops at a branch or a main that others may have been in", () => {
  const unsure = { ...clean, shape: { _tag: "not-compared", reason: "no-shape" } } as const;
  const newer = { ...around, isMainNewer: true };
  expect(whyAsk(plan, clean, { ...around, isBranchOwn: false })).toBe("branch");
  expect(whyAsk(plan, clean, newer)).toBeNull();
  expect(whyAsk(plan, unsure, around)).toBeNull();
  expect(whyAsk(plan, unsure, newer)).toBe("others-changed");
  expect(whyAsk(plan, clean, { ...newer, namesOldPart: true })).toBe("same-look");
  expect(whyAsk(plan, clean, { ...around, hasNewHole: true })).toBeNull();
  expect(whyAsk(plan, unsure, { ...around, hasNewHole: true })).toBe("hole");
  // What others changed is answered with one click, so nothing else may hide behind it.
  expect(whyAsk(plan, unsure, { ...newer, isBranchOwn: false })).toBe("branch");
  expect(whyAsk(plan, unsure, { ...newer, namesOldPart: true })).toBe("same-look");
  expect(whyAsk(plan, { ...unsure, holds: [] } as Checked, newer)).toBe("unknown");
  expect(whyAsk(plan, clean, { ...around, namesOldPart: true })).toBeNull();
});

it("says the most serious one first", () => {
  const all = {
    ...clean,
    problems: [problem(false, "WARNING")],
    assemblies: { lostParts: [], isComplete: false },
    alsoChanges: { partStudios: ["Other"], notChecked: [] },
  };
  const { assemblies: _assemblies, ...less } = all;
  expect(whyAsk(plan, all, around)).toBe("assembly");
  expect(whyAsk(plan, less, around)).toBe("feature");
});
