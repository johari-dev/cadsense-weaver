import {
  type CadConflict,
  type CadDraft,
  CadRequestError,
  type OnshapeMicroversionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { fitsFields, insertionIndex, planSteps } from "../batch/featureDiff.ts";
import { findValueConflicts } from "../batch/tables.ts";
import { diffFeatures, workingListProblem } from "./featureList.ts";
import { variableChangesOn } from "./variableChanges.ts";

export type Edits = Pick<CadDraft, "workingFeatures" | "variableChanges" | "partLooks">;
type Base = Pick<CadDraft, "baseFeatures" | "variableStudios">;

/** The same three-way comparison as Send. An answer only decides the fields both sides touched. */
export const rebaseExternal = Effect.fnUntraced(function* (
  base: Base,
  main: Base,
  edits: Edits,
  microversionId: OnshapeMicroversionId,
  use: "main" | "local" | undefined,
) {
  const operations = diffFeatures(base.baseFeatures, edits.workingFeatures);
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
    conflicts.push(...clash);
    return clash.length === 0 || use !== "main";
  });
  if (conflicts.length && !use)
    return yield* new CadRequestError({
      reason: "draft-has-edits",
      syncConflict: { microversionId, conflicts },
    });

  const unsafe = new CadRequestError({ reason: "invalid-edit" });
  const variableChanges = variableChangesOn(main.variableStudios, changes);
  if (variableChanges === null || plan.hasMissingPick || plan.unreadable.length)
    return yield* unsafe;

  const originals = new Map(base.baseFeatures.map((feature) => [feature.featureId, feature]));
  const current = new Map(main.baseFeatures.map((feature) => [feature.featureId, feature]));
  for (const step of plan.steps) {
    if (step._tag === "delete") current.delete(step.featureId);
    if (step._tag === "update") current.set(step.to.featureId, step.to);
  }
  const workingFeatures = [...current.values()];
  // Preserve insertion order even when main deleted the preceding feature. A local edit of
  // a deleted feature is an add now, but only after the user chose the draft.
  for (const operation of operations) {
    if (operation._tag === "delete-feature") continue;
    const { feature } = operation;
    const placeholder = feature.featureId;
    if (operation._tag === "update-feature") {
      const original = originals.get(placeholder);
      if (!original || !fitsFields(original, feature)) return yield* unsafe;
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
  const partLooks = edits.partLooks ?? [];
  if (
    workingListProblem(main.baseFeatures, workingFeatures) ||
    partLooks.some(({ madeBy }) => !workingFeatures.some((one) => one.featureId === madeBy))
  )
    return yield* unsafe;
  return { workingFeatures, variableChanges, partLooks };
});
