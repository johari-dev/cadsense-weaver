import {
  type CadConflict,
  type CadDraft,
  CadRequestError,
  type CadPartStudioRef,
  type OnshapeMicroversionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { fitsFields, insertionIndex, planSteps } from "../batch/featureDiff.ts";
import { sameFeatureJson } from "../batch/sameFeatureJson.ts";
import { findValueConflicts } from "../batch/tables.ts";
import { diffFeatures, workingListProblem } from "./featureList.ts";
import { variableChangesOn } from "./variableChanges.ts";

export type Edits = Pick<CadDraft, "workingFeatures" | "variableChanges" | "partLooks">;
type Base = Pick<CadDraft, "baseFeatures" | "variableStudios">;

/** A previous send may have assigned an Onshape id to what is still an add here. */
export type AlreadyAdded = (
  source: CadPartStudioRef,
  base: Base["baseFeatures"],
  operations: CadDraft["operations"],
  incoming: Base["baseFeatures"],
) => boolean;

/** The same three-way comparison as Send. An answer only decides the fields both sides touched. */
export const rebaseExternal = Effect.fnUntraced(function* (
  base: Base,
  main: Base & {
    readonly source: CadPartStudioRef;
    readonly alreadyAdded: AlreadyAdded | undefined;
  },
  edits: Edits,
  microversionId: OnshapeMicroversionId,
  use: Parameters<typeof planSteps>[0]["forDraft"],
  acceptedDeletions: Edits["variableChanges"] = [],
) {
  const incoming = new Map(main.baseFeatures.map((feature) => [feature.featureId, feature]));
  const current = new Map(incoming);
  const originals = new Map(base.baseFeatures.map((feature) => [feature.featureId, feature]));
  const operations = [...diffFeatures(base.baseFeatures, edits.workingFeatures)];
  const unsafe = new CadRequestError({ reason: "draft-has-edits" });
  if (main.alreadyAdded?.(main.source, base.baseFeatures, operations, main.baseFeatures))
    return yield* unsafe;
  // A name or color is also an edit to a body whose maker has disappeared from main.
  for (const { madeBy } of edits.partLooks ?? []) {
    const feature = originals.get(madeBy);
    if (
      feature &&
      !current.has(madeBy) &&
      !operations.some((op) => op._tag === "update-feature" && op.feature.featureId === madeBy)
    )
      operations.push({ _tag: "update-feature", feature });
  }
  const plan = planSteps({
    base: base.baseFeatures,
    main: main.baseFeatures,
    operations,
    forDraft: use ?? "local",
  });
  const conflicts: CadConflict[] = [...plan.conflicts];
  const changes = edits.variableChanges.filter((change) => {
    const clash = findValueConflicts({
      base: base.variableStudios,
      main: main.variableStudios,
      changes: [change],
    });
    // A variable the user agreed to lose no longer has a row, even in an older draft.
    if (
      clash.some((one) => one._tag === "variable-value" && one.main === null) &&
      acceptedDeletions.some(
        (one) => one.elementId === change.elementId && one.name === change.name,
      )
    )
      return false;
    conflicts.push(...clash);
    return clash.length === 0 || use !== "main";
  });
  if (conflicts.length && typeof use === "object")
    return yield* new CadRequestError({ reason: "draft-changed" });
  if (conflicts.length && !use)
    return yield* new CadRequestError({
      reason: "draft-has-edits",
      syncConflict: { microversionId, conflicts },
    });

  const variableChanges = variableChangesOn(main.variableStudios, changes);
  if (variableChanges === null || plan.hasMissingPick || plan.unreadable.length)
    return yield* unsafe;

  for (const step of plan.steps) {
    if (step._tag === "delete") current.delete(step.featureId);
    if (step._tag === "update") current.set(step.to.featureId, step.to);
  }
  // If only the draft touched a feature the planner cannot express, carry it over intact.
  for (const operation of operations) {
    if (operation._tag !== "update-feature") continue;
    const { feature } = operation;
    const original = originals.get(feature.featureId);
    const from = incoming.get(feature.featureId);
    if (!original || !from || fitsFields(original, feature)) continue;
    if (!sameFeatureJson(original, from)) return yield* unsafe;
    current.set(feature.featureId, feature);
  }
  const workingFeatures = [...current.values()];
  // Preserve insertion order even when main deleted the preceding feature. A local edit of
  // a deleted feature is an add now, but only after the user chose the draft.
  for (const operation of operations) {
    if (operation._tag === "delete-feature") continue;
    const { feature } = operation;
    const placeholder = feature.featureId;
    if (operation._tag === "update-feature") {
      if (current.has(placeholder) || use === "main") continue;
    } else if (current.has(placeholder)) return yield* unsafe;
    const index = insertionIndex({
      working: edits.workingFeatures,
      current: workingFeatures.map((one) => one.featureId),
      featureIds: {},
      placeholder,
    });
    workingFeatures.splice(index, 0, feature);
  }
  const partLooks = (edits.partLooks ?? []).filter(
    ({ madeBy }) => use !== "main" || workingFeatures.some((one) => one.featureId === madeBy),
  );
  if (
    workingListProblem(main.baseFeatures, workingFeatures) ||
    partLooks.some(({ madeBy }) => !workingFeatures.some((one) => one.featureId === madeBy))
  )
    return yield* unsafe;
  return { workingFeatures, variableChanges, partLooks };
});
