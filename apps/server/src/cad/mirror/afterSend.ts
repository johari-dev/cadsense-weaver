import {
  type CadBatch,
  type CadDraft,
  type CadManifest,
  type CadPartLook,
  CadRequestError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { withFeatureIds } from "../batch/featureDiff.ts";
import { withValues } from "../batch/tables.ts";
import { sameJson } from "./featureList.ts";
import { type Edits, rebaseExternal } from "./rebaseExternal.ts";
import { variableChangesOn } from "./variableChanges.ts";

/** From the saved send, only once the merge was found in main. */
export type Sent = Pick<CadBatch, "plan" | "featureIds"> &
  Pick<CadManifest, "accountId" | "apiVersion"> &
  Pick<CadDraft, "workingFeatures" | "historySince"> & {
    /** The cutoff for a second click, in the freshly numbered undo history. */
    readonly onRebased?: (revisionAt: (before: number) => number) => void;
  };

/** Compare with the click, so returning to a pre-send value counts as a new edit too. */
export const afterSend = (
  sent: Sent,
  {
    baseFeatures: beforeSend,
    variableStudios: tables,
  }: Pick<CadDraft, "baseFeatures" | "variableStudios">,
  main: Pick<CadDraft, "baseFeatures" | "variableStudios"> & Pick<CadManifest, "source">,
) => {
  const { plan, featureIds } = sent;
  const features = (list: CadDraft["workingFeatures"]) =>
    Object.keys(featureIds).length ? list.map((one) => withFeatureIds(one, featureIds)) : list;
  const values = plan.variableChanges ?? [];
  const base = {
    baseFeatures: features(sent.workingFeatures),
    variableStudios: withValues(tables, values),
  };
  const previousValues = tables.flatMap(({ elementId, variables }) =>
    variables.flatMap(({ name, expression }) =>
      values.some((one) => one.elementId === elementId && one.name === name)
        ? [{ elementId, name, expression }]
        : [],
    ),
  );
  const laterLook = ({ madeBy, nth, given, name, color }: CadPartLook): CadPartLook[] => {
    const old = plan.partLooks?.find((one) => one.madeBy === madeBy && one.nth === nth);
    const renamed = name !== undefined && name !== old?.name;
    const recolored = color !== undefined && !sameJson(color, old?.color);
    if (!renamed && !recolored) return [];
    return [
      {
        madeBy: featureIds[madeBy] ?? madeBy,
        nth,
        given,
        ...(renamed && { name }),
        ...(recolored && { color }),
      },
    ];
  };
  return Effect.fnUntraced(function* (edits: Edits, mode: "history" | "live" = "live") {
    // Undo may have removed only one field of a look. Without its previous Onshape
    // value we cannot express the undo on the new base. Keep the original draft.
    if (mode === "live") {
      for (const sentLook of plan.partLooks ?? []) {
        if (!edits.workingFeatures.some((feature) => feature.featureId === sentLook.madeBy))
          continue;
        const current = edits.partLooks?.find(
          (one) => one.madeBy === sentLook.madeBy && one.nth === sentLook.nth,
        );
        if (
          (sentLook.name !== undefined && current?.name === undefined) ||
          (sentLook.color !== undefined && current?.color === undefined)
        )
          return yield* new CadRequestError({ reason: "draft-changed" });
      }
    }
    const later = edits.variableChanges;
    const restored = previousValues.filter(
      ({ elementId, name }) =>
        !later.some((one) => one.elementId === elementId && one.name === name),
    );
    const variableChanges = variableChangesOn(base.variableStudios, [...later, ...restored]);
    if (!variableChanges || previousValues.length !== values.length)
      return yield* new CadRequestError({ reason: "draft-changed" });
    return yield* rebaseExternal(
      base,
      { ...main, alreadyAdded: undefined },
      {
        workingFeatures: features(edits.workingFeatures),
        variableChanges,
        partLooks: edits.partLooks?.flatMap(laterLook) ?? [],
      },
      main.source.microversionId,
      mode === "history" ? "local" : { beforeSend },
    );
  });
};
