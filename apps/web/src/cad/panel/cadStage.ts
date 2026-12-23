import type {
  CadBatch,
  CadDraft,
  CadFeatureProblem,
  CadLocalCopyStatus,
  CadLocalRebuild,
  CadLocalResult,
  CadMilestone,
  CadModelSource,
  CadPartStudioRef,
} from "@t3tools/contracts";

/** Temporary branches are left in Onshape. Until they are discarded, the server applies nothing else. */
export const hasBranches = ({ branchWorkspaceId, replacedBranchIds }: CadBatch) =>
  branchWorkspaceId !== null || replacedBranchIds.length > 0;

/** The local copy at `source` still starts from the version the batch was made from. */
export const isFromSameBase = (batch: CadBatch, source: CadPartStudioRef) =>
  source.elementId === batch.plan.source.elementId &&
  source.microversionId === batch.plan.source.microversionId;

/**
 * The batch is about this draft's Part Studio, at any version. Importing or starting a part can leave an
 * unfinished batch of another one behind. Every workspace of a document has the same element ids.
 */
export const isBatchOf = (batch: CadBatch, source: CadPartStudioRef | null | undefined) =>
  source?.documentId === batch.plan.source.documentId &&
  source.workspaceId === batch.plan.source.workspaceId &&
  source.elementId === batch.plan.source.elementId;

/** The merge is in Onshape, and the local copy still starts from the version before it. */
export const isCopyBehind = (batch: CadBatch, draft: CadDraft | null) =>
  draft !== null && draft.manifest !== null && isFromSameBase(batch, draft.manifest.source);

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
  if (draft !== null && !isBatchOf(batch, draft.manifest?.source)) return false;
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

/** Main, this computer's rebuild of the draft, or the temporary branch. */
export type CadShape = CadModelSource["_tag"];

type LocalCopy = NonNullable<CadLocalCopyStatus["copy"]>;

/**
 * The shapes there are to look at, from main to the temporary branch. This computer's is one of them
 * while the draft has changes. The branch's is, once Onshape has rebuilt every change on it and until
 * main has them. Onshape has no shape of a part it has never seen.
 */
export const shapesOf = (
  copy: LocalCopy,
  batch: CadBatch | null,
  rebuild: CadLocalRebuild | null,
): ReadonlyArray<CadModelSource> => {
  const shapes: CadModelSource[] = copy.onshape === null ? [] : [{ _tag: "synced" }];
  const local = rebuild?.result;
  if (copy.operationCount > 0 && local?.hasModel) {
    shapes.push({ _tag: "local", draftRevision: local.draftRevision });
  }
  const isBuilt = batch?.state._tag === "ready-to-merge" || batch?.state._tag === "merging";
  if (batch && isBuilt && isBatchOf(batch, copy.onshape?.source)) {
    shapes.push({ _tag: "batch", batchId: batch.batchId });
  }
  return shapes;
};

/** What the panel shows first: whatever has the most of the user's changes. */
export const openingSource = (shapes: ReadonlyArray<CadModelSource>): CadModelSource =>
  shapes.at(-1) ?? { _tag: "synced" };

/**
 * Whether a milestone is of the part that is open, among all that a thread has had. One without a
 * source is from before a part was in Onshape, and stays with it afterwards.
 */
export const isOfPart = ({ source, canRestore }: CadMilestone, { onshape }: LocalCopy) =>
  canRestore ||
  source === null ||
  (source.documentId === onshape?.source.documentId &&
    source.workspaceId === onshape.source.workspaceId &&
    source.elementId === onshape.source.elementId);

/** The draft's features that are not in this computer's shape, in build order. */
export const missingFeatures = ({ features, stop }: CadLocalResult) =>
  features.filter(
    ({ featureId, status }) => status === "NOT_BUILT" || featureId === stop?.featureId,
  );

/**
 * Changes whenever `source` has another model than before. All Part Studios of a document share its
 * microversion, so the synced model also needs its Part Studio's id.
 */
export const modelRevision = (
  source: CadModelSource,
  copy: LocalCopy,
  batch: CadBatch | null,
): string => {
  switch (source._tag) {
    case "synced":
      return copy.onshape === null
        ? "none"
        : `${copy.onshape.source.elementId}/${copy.onshape.source.microversionId}`;
    case "local":
      return String(source.draftRevision);
    case "batch":
      return batch?.checkedBranch ?? source.batchId;
  }
};

/** The batch broke this feature. */
export const isNewFailure = ({ status, brokenBefore }: CadFeatureProblem) =>
  !brokenBefore && (status === "ERROR" || status === "UNKNOWN");
