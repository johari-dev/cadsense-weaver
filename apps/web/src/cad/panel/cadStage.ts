import type {
  CadBatch,
  CadDraft,
  CadFeatureProblem,
  CadLocalCopyStatus,
  CadModelSource,
} from "@t3tools/contracts";

/** Temporary branches are left in Onshape. Until they are discarded, the server applies nothing else. */
export const hasBranches = ({ branchWorkspaceId, replacedBranchIds }: CadBatch) =>
  branchWorkspaceId !== null || replacedBranchIds.length > 0;

/** The merge is in Onshape, and the local copy still starts from the version before it. */
export const isCopyBehind = (batch: CadBatch, draft: CadDraft | null) =>
  draft !== null &&
  draft.manifest?.source.elementId === batch.plan.source.elementId &&
  draft.manifest.source.microversionId === batch.plan.source.microversionId;

/** Names a batch in the state it was put away in, so that a later result shows again. */
export const dismissalOf = ({ batchId, state }: CadBatch) => `${batchId}:${state._tag}`;

/** Main may not hold the draft's version of everything, or may hold something nobody checked. */
export const isMixedMerge = ({ state }: CadBatch) => "unchecked" in state && state.unchecked;

/** Someone else's save went into the merge. Unknown, so false, when Onshape's answer was lost. */
export const isSavedMeanwhile = ({ state, checkedAgainst }: CadBatch) =>
  "mergedInto" in state && state.mergedInto !== null && state.mergedInto !== checkedAgainst;

/** The batch the panel is about, or null when it is about the draft. */
export function shownBatch(
  batch: CadBatch | null,
  draft: CadDraft | null,
  dismissed: string | null,
): CadBatch | null {
  if (batch === null) return null;
  switch (batch.state._tag) {
    case "draft":
    case "applying":
    case "checking":
    case "conflicted":
    case "ready-to-merge":
    case "merging":
    case "failed":
    case "interrupted":
      return batch;
    case "merged-unverified":
    case "merged":
    case "merged-broken": {
      if (draft === null) return null;
      // Until the local copy catches up, its changes are already in Onshape and must not look pending.
      if (isCopyBehind(batch, draft)) return batch;
      if (hasBranches(batch)) return batch;
      const movedOn = draft.operations.length > 0;
      return movedOn || dismissalOf(batch) === dismissed ? null : batch;
    }
    case "discarded":
      // Once the local copy is newer than what was applied, it shows what main really holds.
      return batch.state.mayBeInMain &&
        isCopyBehind(batch, draft) &&
        dismissalOf(batch) !== dismissed
        ? batch
        : null;
  }
}

/** Edits made now would be left out of what Onshape has, and the next sync would drop them. */
export function locksDraft(batch: CadBatch, draft: CadDraft | null): boolean {
  switch (batch.state._tag) {
    case "draft":
    case "applying":
    case "checking":
    case "merging":
      return true;
    case "interrupted":
      return batch.state.during === "merging";
    case "merged-unverified":
    case "merged":
    case "merged-broken":
      return isCopyBehind(batch, draft);
    case "conflicted":
    case "ready-to-merge":
    case "failed":
    case "discarded":
      return false;
  }
}

/**
 * What the panel shows first: the branch's model once Onshape has rebuilt every change on it and until
 * main has them, and otherwise the synced one.
 */
export const openingSource = (batch: CadBatch | null): CadModelSource =>
  batch?.state._tag === "ready-to-merge" || batch?.state._tag === "merging"
    ? { _tag: "batch", batchId: batch.batchId }
    : { _tag: "synced" };

/**
 * Changes whenever `source` has another model than before. All Part Studios of a document share its
 * microversion, so the synced model also needs its Part Studio's id.
 */
export const modelRevision = (
  source: CadModelSource,
  copy: NonNullable<CadLocalCopyStatus["copy"]>,
  batch: CadBatch | null,
): string =>
  source._tag === "batch"
    ? (batch?.checkedBranch ?? source.batchId)
    : copy.onshape === null
      ? "not in Onshape"
      : `${copy.onshape.source.elementId}/${copy.onshape.source.microversionId}`;

/** The batch broke this feature. */
export const isNewFailure = ({ status, brokenBefore }: CadFeatureProblem) =>
  !brokenBefore && (status === "ERROR" || status === "UNKNOWN");
