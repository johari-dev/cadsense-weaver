import type {
  CadBatch,
  CadDraft,
  CadDrawingCoverage,
  CadFeatureProblem,
  CadLocalCopyStatus,
  CadLocalRebuild,
  CadLocalResult,
  CadMilestone,
  CadModelSource,
  CadPartStudioRef,
  CadPlacing,
} from "@t3tools/contracts";

import { changeCount } from "./cadChanges";
type LocalCopy = NonNullable<CadLocalCopyStatus["copy"]>;

/** Temporary branches are left in Onshape. Until they are discarded, the server applies nothing else. */
export const hasBranches = ({ branchWorkspaceId, replacedBranchIds }: CadBatch) =>
  branchWorkspaceId !== null || replacedBranchIds.length > 0;

/** Every workspace of a document has the same element ids. */
export const isSamePart = (
  one: Omit<CadPartStudioRef, "microversionId">,
  other: Omit<CadPartStudioRef, "microversionId">,
) =>
  one.documentId === other.documentId &&
  one.workspaceId === other.workspaceId &&
  one.elementId === other.elementId;

/** A shape read leaves the draft ready to send. A save on blur can advance the
 * revision before the click. OpenEdits settles those saves on this same base. */
export const waitsForDraft = (
  syncing: boolean,
  copy: LocalCopy | null | undefined,
  draft: CadDraft | null,
  placing: CadPlacing | null,
) => {
  if (!syncing) return false;
  if (!copy?.readingShapeOnly || !copy.onshape || !draft?.manifest) return true;
  // Placed bodies from this draft are identified in the shape before Send.
  if (placing?.parts.some(({ part }) => part._tag === "draft")) return true;
  const { source } = copy.onshape;
  return (
    !isSamePart(source, draft.manifest.source) ||
    source.microversionId !== draft.manifest.source.microversionId
  );
};

/** Only a merge of the checked branch onto the original Main can carry its picture forward. */
export const exactMerge = ({ state, checkedAgainst, checkedBranch, plan }: CadBatch) =>
  state._tag === "merged" &&
  !state.unchecked &&
  checkedBranch !== null &&
  state.mergedInto === checkedAgainst &&
  checkedAgainst === plan.source.microversionId &&
  !plan.placed &&
  !plan.otherParts?.length
    ? state.microversionId
    : null;

// Only for the local viewer and its labels. Send, placement and editing on
// synced faces still use the independent result checked against the new base.
export function studioDrawing(
  partNow: LocalCopy,
  picture: CadLocalRebuild["partPicture"],
): CadLocalResult | null {
  const partSource = partNow.onshape?.source;
  if (
    !picture ||
    !partSource ||
    !isSamePart(picture.source, partSource) ||
    picture.source.microversionId !== partSource.microversionId ||
    picture.result.draftRevision !== partNow.draftRevision ||
    !partNow.operationCount ||
    partNow.workingFilesProblem
  )
    return null;
  return picture.result;
}

export function sizesOf(draft: CadDraft | null) {
  return draft?.variableChanges.length &&
    !draft.operations.length &&
    !draft.partLooks?.length &&
    !draft.otherParts?.length &&
    !draft.workingFilesProblem
    ? draft.variableChanges
    : undefined;
}

export function showsRebasedSizes(
  before: CadDraft["variableChanges"],
  revision: number,
  plan: CadBatch["plan"],
  copy: LocalCopy,
  draft: CadDraft,
) {
  const part = copy.onshape?.source;
  if (!part || !plan.variableChanges?.length) return false;
  // The copy status triggers the read of the rebased draft. Leave its
  // existing frame alone during that read, then check every changed row.
  if (draft.revision === revision) return true;
  // A row the user reverted before Send landed can disappear from the old
  // list. Matching the remaining rows alone would then miss its new base.
  if (
    !plan.variableChanges.every((row) =>
      before.some((size) => size.elementId === row.elementId && size.name === row.name),
    )
  )
    return false;
  const sizes = sizesOf(draft);
  return (
    draft.revision === copy.draftRevision &&
    draft.manifest?.source.microversionId === part.microversionId &&
    isSamePart(draft.manifest.source, part) &&
    sizes?.length === before.length &&
    sizes.every(({ elementId, name, expression }, i) => {
      const row = before[i]!;
      return row.elementId === elementId && row.name === name && row.expression === expression;
    })
  );
}

/** The local copy at `source` still starts from the version the batch was made from. */
export const isFromSameBase = (batch: CadBatch, source: CadPartStudioRef) =>
  isSamePart(source, batch.plan.source) &&
  source.microversionId === batch.plan.source.microversionId;

/** Returning to the previous values leaves an empty list until the copy catches
 * up. Its synced file is Now. Only compare values actually read on that file. */
export function restoredSizes(
  batch: CadBatch | null,
  copy: LocalCopy | null,
  draft: CadDraft | null,
) {
  const part = copy?.onshape?.source;
  const landed = batch && exactMerge(batch);
  if (
    !batch ||
    !copy ||
    !part ||
    !landed ||
    landed === part.microversionId ||
    !isFromSameBase(batch, part) ||
    copy.draftRevision <= batch.plan.draftRevision ||
    copy.operationCount ||
    copy.workingFilesProblem ||
    !batch.plan.variableChanges?.length ||
    batch.plan.operations.length ||
    batch.plan.partLooks?.length
  )
    return null;
  if (
    draft?.revision !== copy.draftRevision ||
    !draft.manifest ||
    !isFromSameBase(batch, draft.manifest.source)
  )
    return [];
  // Follow the saved changes' order. Onshape can return the studios in any order.
  return batch.plan.variableChanges.flatMap(({ elementId, name }) => {
    const studio = draft.variableStudios.find((table) => table.elementId === elementId);
    const row = studio?.variables.find((variable) => variable.name === name);
    return row ? [{ elementId, name, expression: row.expression.trim() }] : [];
  });
}

/**
 * Importing or starting a part can leave an unfinished batch of another one behind. A batch newer than
 * the copy is its own: the news that a part was linked can come after the batch that went there.
 */
export const isOfOtherPart = ({ plan }: CadBatch, { onshape, draftRevision }: LocalCopy) =>
  plan.draftRevision <= draftRevision &&
  (onshape === null || !isSamePart(onshape.source, plan.source));

/** The merge is in Onshape, and the local copy still starts from the version before it. */
export const isCopyBehind = (batch: CadBatch, draft: CadDraft | null) =>
  draft !== null && draft.manifest !== null && isFromSameBase(batch, draft.manifest.source);

/** Dismissing a clean merge must never hide a later warning. */
export const dismissalOf = (batch: CadBatch) => {
  const { batchId, state } = batch;
  if (batch.brokenSizes) return `${batchId}:size-warning:${batch.brokenSizes.batchId}`;
  if (
    state._tag === "merged" &&
    (state.unchecked || state.lacksLooks || state.lacksHolds || state.overwritten?.length)
  )
    return `${batchId}:merged-warning`;
  return `${batchId}:${state._tag}`;
};

/** Main may not hold the draft's version of everything, or may hold something nobody checked. */
export const isMixedMerge = ({ state }: CadBatch) => "unchecked" in state && state.unchecked;

/** A merge of it was sent, and nobody has seen yet whether main has it. */
export const mayHaveLanded = ({ state, mayBeInMain }: CadBatch) =>
  mayBeInMain === true ||
  state._tag === "merging" ||
  state._tag === "merged-unverified" ||
  (state._tag === "interrupted" && state.during === "merging") ||
  (state._tag === "discarded" && state.mayBeInMain);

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
  if (batch.brokenSizes && dismissed !== dismissalOf(batch)) return batch;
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
      if (batch.finishing || batch.queuedRevision !== undefined || isCopyBehind(batch, draft))
        return batch;
      if (hasBranches(batch)) return batch;
      // A draft that holds nothing from main was only synced past the merge, and does not know of it.
      const movedOn = changeCount(draft) > 0 && draft.baseFeatures.length > 0;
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

/** The last send is in main and has nothing more to say, so the next one can go, also while its card is there. */
export const isOver = (batch: CadBatch | null, draft: CadDraft | null) =>
  batch?.state._tag === "merged" &&
  !isMixedMerge(batch) &&
  (shownBatch(batch, draft, dismissalOf(batch)) === null ||
    // Only the drawing can still be pending once recovery has cleaned up
    // and the open draft is based on this very merge.
    (batch.finishing === "restoring" &&
      !hasBranches(batch) &&
      !!draft?.manifest &&
      draft.revision > batch.plan.draftRevision &&
      isSamePart(draft.manifest.source, batch.plan.source) &&
      draft.manifest.source.microversionId === batch.state.microversionId));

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
    // Once it is agreed to, the merge follows at once.
    case "ready-to-merge":
      return batch.agreed !== undefined;
    case "conflicted":
    case "failed":
    case "discarded":
      return false;
  }
}

/**
 * Weaver is bringing the copy up to a merge. Until then it is still from before the send, so the branch's shape, which
 * is what was merged, is the newest there is to look at.
 */
const isComingUp = (batch: CadBatch, { onshape }: LocalCopy) =>
  batch.finishing !== undefined &&
  batch.hasBranchShape === true &&
  (batch.state._tag === "merged-unverified" || batch.state._tag === "merged") &&
  onshape !== null &&
  isFromSameBase(batch, onshape.source);

/** The copy can arrive before its rebuild starts. The previous result keeps its
 * drawing available, but says nothing about whether this edit can be shown. */
export const finishedLocalResult = (rebuild: CadLocalRebuild | null, revision: number) =>
  rebuild?.rebuilding === null && rebuild.result?.draftRevision === revision
    ? rebuild.result
    : null;

export const hasCoverage = (coverage: CadDrawingCoverage | undefined) =>
  !!(coverage?.features.length || coverage?.sizes.length || coverage?.looks?.length);

export function drawingCoverage(
  copy: LocalCopy,
  drawing: Pick<CadLocalResult, "draftRevision" | "coverage"> | null | undefined,
) {
  const coverage = drawing?.coverage;
  const source = copy.onshape?.source;
  return coverage &&
    source &&
    drawing.draftRevision === copy.draftRevision &&
    isSamePart(coverage.source, source) &&
    coverage.source.microversionId === source.microversionId
    ? coverage
    : undefined;
}

export const undrawnEdits = (coverage: CadDrawingCoverage | undefined) =>
  coverage
    ? [...coverage.features, ...coverage.sizes, ...(coverage.looks ?? [])].filter(
        (edit) => !edit.drawn,
      )
    : [];

/** Only compare the two files of this edit. A ready preview can arrive
 * before the comparison, while an undrawn edit needs it immediately. */
export function studioCheck(copy: LocalCopy, rebuild: CadLocalRebuild | null) {
  const { draftRevision } = copy;
  const result = rebuild?.result?.draftRevision === draftRevision ? rebuild.result : null;
  const preview = rebuild?.preview?.draftRevision === draftRevision ? rebuild.preview : null;
  const file =
    preview?._tag === "ready" ? preview : preview?._tag === "failed" ? preview.partial : undefined;
  const model = result?.modelId ?? result?.partly?.modelId;
  const coverage = drawingCoverage(copy, result);
  const answer = rebuild?.verdict;
  const verdict =
    answer?.draftRevision === draftRevision &&
    (!result?.coverage || coverage) &&
    (!answer.models ||
      (answer.models.localModelId === model && answer.models.onshapeModelId === file?.modelId))
      ? answer
      : undefined;
  const cause = verdict?._tag === "disagrees" ? verdict.causes[0] : undefined;
  // A stopped local rebuild can still represent the whole edit. Only
  // a known omission lets an unchecked preview take its place.
  const known = hasCoverage(coverage);
  const missing = known ? undrawnEdits(coverage) : ((result?.partly ?? result)?.leftOut ?? []);
  const missesParts = !known && result?.partly?.missesParts;
  // A missing appearance gets a notice but says nothing about the local geometry.
  const omitted = missing.some((edit) => !("madeBy" in edit)) || missesParts;
  return {
    cause,
    file,
    coverage: known ? coverage : undefined,
    // Without coverage or a background check the original stop explains the omission.
    missing: known || (model && preview && (!result?.coverage || coverage)) ? missing : [],
    missesParts,
    model,
    hold: !!model && !!file && (cause !== undefined || (!omitted && verdict?._tag !== "agrees")),
  };
}

/** Main, this computer's rebuild of the draft or of a milestone, or the temporary branch. */
export type CadShape = CadModelSource["_tag"];

/**
 * The shapes there are to look at, from main to the temporary branch. This computer's is one of them
 * while the draft has changes. The branch's is, once Onshape has rebuilt every change on it and until
 * the copy has them from main. Onshape has no shape of a part it has never seen.
 */
export const shapesOf = (
  copy: LocalCopy,
  batch: CadBatch | null,
  rebuild: CadLocalRebuild | null,
  previous?: CadModelSource,
  holdLocal = studioCheck(copy, rebuild).hold,
  keepPrevious = false,
): ReadonlyArray<CadModelSource> => {
  const { onshape } = copy;
  const shapes: CadModelSource[] =
    onshape === null
      ? []
      : [
          {
            _tag: "synced",
            base: {
              elementId: onshape.source.elementId,
              microversionId: onshape.source.microversionId,
            },
          },
        ];
  const local = rebuild?.result;
  // Where this computer cannot rebuild the whole part, what it has of the changes on Onshape's last shape.
  const modelId = local?.modelId ?? local?.partly?.modelId;
  const verdict = rebuild?.preview;
  const preview = verdict?._tag === "failed" ? verdict.partial : verdict;
  if (
    copy.operationCount > 0 &&
    !holdLocal &&
    (preview?._tag === "ready" || preview?._tag === "partial") &&
    preview.draftRevision === copy.draftRevision &&
    (rebuild?.rebuilding ?? local?.draftRevision) === copy.draftRevision
  ) {
    shapes.push({
      _tag: "local",
      draftRevision: preview.draftRevision,
      modelId: preview.modelId,
      preview,
    });
  } else if (
    copy.operationCount > 0 &&
    previous?._tag === "local" &&
    previous.draftRevision < copy.draftRevision &&
    (keepPrevious ||
      (previous.preview?._tag === "ready" &&
        (!modelId || !local || local.draftRevision <= previous.draftRevision)))
  ) {
    // The previous draft's exact shape is newer than or equal to its local one.
    shapes.push(previous);
  } else if (copy.operationCount > 0 && local && modelId) {
    shapes.push({ _tag: "local", draftRevision: local.draftRevision, modelId });
  }
  const isChecked = batch?.state._tag === "ready-to-merge" || batch?.state._tag === "merging";
  if (batch !== null && ((isChecked && !batch.isUnseen) || isComingUp(batch, copy))) {
    shapes.push({ _tag: "batch", batchId: batch.batchId });
  }
  return shapes;
};

/** What the panel shows first: whatever has the most of the user's changes. */
export const openingSource = (shapes: ReadonlyArray<CadModelSource>): CadModelSource =>
  shapes.at(-1) ?? { _tag: "synced", base: null };

/**
 * Whether a milestone is of the part that is open, among all that a thread has had. One without a
 * source is from before a part was in Onshape, and stays with it afterwards.
 */
export const isOfPart = ({ source, canRestore }: CadMilestone, { onshape }: LocalCopy) =>
  canRestore || source === null || (onshape !== null && isSamePart(source, onshape.source));

/** The draft's features that are not in this computer's shape, in build order. */
export const missingFeatures = ({ features }: CadLocalResult) =>
  features.filter(({ status }) => status === "NOT_BUILT" || status === "ERROR");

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
        : `${copy.onshape.source.elementId}/${copy.onshape.source.microversionId}/${copy.shapeStoredAt}`;
    case "local":
    case "milestone":
      return source.modelId;
    case "batch":
      return batch?.checkedBranch ?? source.batchId;
  }
};

/** The batch broke this feature. */
export const isNewFailure = ({ status, brokenBefore }: CadFeatureProblem) =>
  !brokenBefore && (status === "ERROR" || status === "UNKNOWN");

/** Onshape allows a feature without a name, and a row without one would look like nothing is there. */
export const problemName = ({ name, featureId }: CadFeatureProblem) =>
  name.trim() === "" ? featureId : name;

/**
 * Problems by what has to be fixed: new failures first, each with the new failures it caused, then
 * warnings, then what was broken before. Only a first cause has others under it, so every problem is
 * in here exactly once, whatever the server says about causes.
 */
export const problemCauses = (problems: ReadonlyArray<CadFeatureProblem>) => {
  const failures = problems.filter(isNewFailure);
  const known = new Set(failures.map(({ featureId }) => featureId));
  const isFirst = ({ causedBy }: CadFeatureProblem) => causedBy == null || !known.has(causedBy);
  const firstIds = new Set(failures.filter(isFirst).map(({ featureId }) => featureId));
  const isUnder = (problem: CadFeatureProblem) =>
    isNewFailure(problem) && problem.causedBy != null && firstIds.has(problem.causedBy);
  const rank = (problem: CadFeatureProblem) =>
    problem.brokenBefore ? 2 : isNewFailure(problem) ? 0 : 1;
  // The contract does not rule out two entries for one feature. That is one thing to fix, and what
  // it broke stands under the first entry only.
  const seen = new Set<string>();
  const names: string[] = [];
  const causes = problems
    .filter((problem) => !isUnder(problem))
    .toSorted((a, b) => rank(a) - rank(b))
    .map((cause) => {
      const { featureId } = cause;
      if (!isNewFailure(cause) || seen.has(featureId)) return { cause, affected: [] };
      seen.add(featureId);
      names.push(problemName(cause));
      return {
        cause,
        affected: problems.filter((one) => isUnder(one) && one.causedBy === featureId),
      };
    });
  return {
    causes,
    /** The new failures to fix, by name, and how many others broke because of them. */
    names,
    affected: failures.filter(isUnder).length,
  };
};
