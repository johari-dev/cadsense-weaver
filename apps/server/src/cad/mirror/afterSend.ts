import {
  type CadBatch,
  type CadBatchId,
  type CadDraft,
  type CadManifest,
  type CadPartLook,
  CadRequestError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { withFeatureIds } from "../batch/featureDiff.ts";
import { withValues } from "../batch/tables.ts";
import { sameJson } from "./featureList.ts";
import type { Reads } from "./PartStudioReads.ts";
import { type Edits, rebaseExternal } from "./rebaseExternal.ts";
import { variableChangesOn } from "./variableChanges.ts";

/** A merge of the checked branch directly into its base. Only the receipt
 * for this click authorizes using these lists as the new Main. */
export interface CheckedMerge {
  readonly batchId: CadBatchId;
  readonly mainAt: string;
  readonly microversionId: CadManifest["source"]["microversionId"];
  readonly modelId?: string;
  /** Claim the panel download for the copy. Release the batch model after adoption or cancellation. */
  readonly takeModel?: () => {
    readonly ready: Effect.Effect<string | null>;
    readonly release: Effect.Effect<void>;
  };
  readonly variableStudios: CadDraft["variableStudios"];
  readonly tabs: readonly (Pick<
    CadManifest,
    "featureStatuses" | "libraryVersion" | "serializationVersion"
  > & {
    readonly elementId: CadManifest["source"]["elementId"];
    readonly features: CadDraft["baseFeatures"];
    readonly variableTables?: CadDraft["variableTables"];
  })[];
}

/** From the saved send, only once the merge was found in main. */
type SentTab = Pick<CadBatch, "plan" | "featureIds"> &
  Pick<CadDraft, "workingFeatures" | "historySince">;
export type Sent = SentTab &
  Pick<CadManifest, "accountId" | "apiVersion"> & {
    readonly siblings?: readonly SentTab[];
    readonly merged?: CheckedMerge;
    /** Main's size rows and tip were read back. This says nothing about the feature list. */
    readonly readBackSizesAt?: CheckedMerge["microversionId"];
    /** The selected tab read by the late size check, pinned to readBackSizesAt. */
    readonly sizeFeatures?: ReturnType<Reads["features"]>;
    /** The cutoff for a second click, in the freshly numbered undo history. */
    readonly onRebased?: (revisionAt: (before: number) => number) => void;
  };

/** A clean selection can disappear on a switch. Keep at least one exact history
 * and every sent feature or appearance tied to its original tab. */
export const matchesSend = (
  owner: Pick<Sent, "accountId" | "apiVersion">,
  expected: readonly { plan: CadBatch["plan"]; historySince?: number }[],
  tabs: readonly CadDraft[],
) => {
  const matches = (one: (typeof expected)[number]) =>
    tabs.some(
      (tab) =>
        sameJson(tab.manifest?.source, one.plan.source) &&
        (tab.placementSince ?? tab.historySince) === one.historySince,
    );
  return (
    tabs.every(
      ({ manifest }) =>
        manifest &&
        manifest.accountId === owner.accountId &&
        manifest.apiVersion === owner.apiVersion &&
        manifest.source.documentId === expected[0]?.plan.source.documentId &&
        manifest.source.workspaceId === expected[0]?.plan.source.workspaceId,
    ) &&
    expected.some(matches) &&
    expected.every(
      (one) => (!one.plan.operations.length && !one.plan.partLooks?.length) || matches(one),
    )
  );
};

/** A shared edit is recorded once on the main plan. Apply it in every tab that uses the table. */
export const sentForTab = (
  sent: Sent,
  tab: Pick<
    CadDraft,
    "manifest" | "baseFeatures" | "variableStudios" | "historySince" | "placementSince"
  >,
): SentTab | null => {
  const { manifest } = tab;
  const source = manifest?.source;
  if (
    !manifest ||
    !source ||
    manifest.accountId !== sent.accountId ||
    manifest.apiVersion !== sent.apiVersion ||
    source.documentId !== sent.plan.source.documentId ||
    source.workspaceId !== sent.plan.source.workspaceId
  )
    return null;
  let found = [sent, ...(sent.siblings ?? [])].find(
    (one) => one.plan.source.elementId === source.elementId,
  );
  const historySince = tab.placementSince ?? tab.historySince;
  if (found && (!sameJson(found.plan.source, source) || found.historySince !== historySince)) {
    // A clean tab is not parked. Reopening it gives it a new history.
    if (found.plan.operations.length || found.plan.partLooks?.length) return null;
    found = undefined;
  }
  const variableChanges = (sent.plan.variableChanges ?? []).filter((row) =>
    tab.variableStudios.some((table) => table.elementId === row.elementId),
  );
  return {
    historySince,
    featureIds: found?.featureIds ?? {},
    workingFeatures: found?.workingFeatures ?? tab.baseFeatures,
    plan: {
      source,
      draftRevision: sent.plan.draftRevision,
      operations: [],
      ...found?.plan,
      variableChanges,
    },
  };
};

/** Values an Undo from before Send leaves implicit in the old base. */
export const originalsOf = (
  tables: CadDraft["variableStudios"],
  values: CadDraft["variableChanges"],
) =>
  tables.flatMap(({ elementId, variables }) =>
    variables.flatMap(({ name, expression }) =>
      values.some((one) => one.elementId === elementId && one.name === name)
        ? [{ elementId, name, expression }]
        : [],
    ),
  );

/** Compare with the click, so returning to a pre-send value counts as a new edit too. */
export const afterSend = (
  sent: SentTab,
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
  const previousValues = originalsOf(tables, values);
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
