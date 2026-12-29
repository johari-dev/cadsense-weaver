import type {
  CadBatch,
  CadDraft,
  CadDrawingCoverage,
  CadManifest,
  CadModelFile,
  CadModelSource,
  CadOperation,
  CadVariableChange,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CadBatches from "../batch/CadBatches.ts";
import { sameJson } from "../mirror/featureList.ts";
import * as CadModels from "../models/CadModels.ts";

/** A shape to draw for a thread, and how it differs from the thread's draft. */
export interface LatestShape {
  readonly modelId: string;
  /** Onshape built the first two. A `local` one is this computer's own rebuild of the draft. */
  readonly source: "synced" | "branch" | "local";
  readonly branch?: Pick<CadBatch, "batchId" | "checkedBranch">;
  /** A previous drawing kept because the latest one lost edits. */
  readonly retainedRevision?: number;
  /** A rebuild or comparison can replace a local drawing without editing the draft. */
  readonly isWithdrawn?: Effect.Effect<boolean>;
  /** Draft changes it does not have, as the draft has them now. */
  readonly missing: ReadonlyArray<CadOperation>;
  /** Changes it does have. Empty for a synced shape, which is what the draft is compared with. */
  readonly included: ReadonlyArray<CadOperation>;
  /** Changes it has and the draft has since dropped or made differently. */
  readonly outdated: ReadonlyArray<CadOperation>;
  /** The same two for values in Variable Studios. */
  readonly missingValues: ReadonlyArray<CadVariableChange>;
  /** Some bodies show these values. Others are stale or absent from the local model. */
  readonly partialSizes?: CadDrawingCoverage["sizes"];
  readonly outdatedValues: ReadonlyArray<CadVariableChange>;
  /** Anything else that makes it differ from what the draft says. */
  readonly doubts: ReadonlyArray<string>;
  /** A feature's id in this shape. Onshape gives an added feature another id than the draft's. */
  readonly idInShape: (featureId: string) => string;
}

/**
 * The branch's version as Onshape checked it, while a merge would still bring it in. After a merge or
 * a discard the branch no longer stands for anything, though its model can linger. And while a batch
 * is at work, it does not say what is in its changes, so nobody could tell what the shape has.
 */
const checkedVersion = ({ state, checkedBranch }: CadBatch) =>
  state._tag === "discarded" ||
  state._tag === "applying" ||
  state._tag === "checking" ||
  state._tag.startsWith("merged")
    ? null
    : checkedBranch;

/** Null for a shape rebuilt on this computer, which Onshape has not seen. */
const versionOf = (file: CadModelFile) => ("microversionId" in file ? file.microversionId : null);

/** What the branch's checked shape no longer says for sure. */
const branchDoubts = (
  { state, checkedAgainst, mayBeInMain }: CadBatch,
  { source }: CadManifest,
) => [
  ...(state._tag === "interrupted" && state.during === "applying"
    ? ["Work on this branch was cut off, and this is its shape from before that."]
    : []),
  ...(mayBeInMain ||
  state._tag === "merging" ||
  (state._tag === "interrupted" && state.during === "merging")
    ? ["A merge of this branch was sent and its result is not known, so main may have it already."]
    : []),
  ...(state._tag === "failed"
    ? ["The last attempt with this branch failed, so it may have changed or be gone since."]
    : []),
  // Apply starts the branch from main as it is then, not as it was at the last sync.
  ...(checkedAgainst === source.microversionId
    ? []
    : ["The branch started from another version of main than this draft, so more may differ."]),
];

/** Saved files that the draft refused hold edits that nothing else can list. */
export const refusedEdits = ({ workingFilesProblem }: CadDraft) =>
  workingFilesProblem === null ? [] : [workingFilesProblem];

/**
 * The last shape Onshape built. Null while it has built no part for this thread, as for one that is
 * only on this computer.
 */
export const latestShape = Effect.fn("cad.latestShape")(function* (
  threadId: ThreadId,
  draft: CadDraft,
  onlyOnshape = false,
) {
  const { manifest } = draft;
  if (manifest === null) return null;
  const models = yield* CadModels.CadModels;
  const batches = yield* CadBatches.CadBatches;
  // After Undo the thread can still own a checked branch with changes that are all gone.
  const batch =
    onlyOnshape || draft.operations.length || draft.variableChanges.length
      ? Option.getOrNull(yield* batches.latest({ threadId }).pipe(Stream.runHead))
      : null;
  const { source } = manifest;
  // An import can bring another Part Studio while the last one's branch is still open.
  const isOfDraft =
    batch?.plan.source.documentId === source.documentId &&
    batch.plan.source.workspaceId === source.workspaceId &&
    batch.plan.source.elementId === source.elementId;
  const checked = batch && isOfDraft ? checkedVersion(batch) : null;
  const refused = refusedEdits(draft);

  const readShape = (shape: CadModelSource) =>
    models.read({ threadId, source: shape }).pipe(
      Effect.catchTags({
        CadRequestError: (error) =>
          error.reason === "no-model" ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

  if (batch && checked !== null) {
    const branch = yield* readShape({ _tag: "batch", batchId: batch.batchId });
    if (branch && versionOf(branch) === checked) {
      const { operations, variableChanges = [] } = batch.plan;
      const has = <A>(list: ReadonlyArray<A>, wanted: A) =>
        list.some((one) => sameJson(one, wanted));
      return {
        modelId: branch.modelId,
        source: "branch",
        branch: { batchId: batch.batchId, checkedBranch: checked },
        missing: draft.operations.filter((one) => !has(operations, one)),
        included: operations,
        outdated: operations.filter((one) => !has(draft.operations, one)),
        missingValues: draft.variableChanges.filter((one) => !has(variableChanges, one)),
        outdatedValues: variableChanges.filter((one) => !has(draft.variableChanges, one)),
        doubts: [...refused, ...branchDoubts(batch, manifest)],
        idInShape: (featureId) =>
          Object.entries(batch.featureIds).find(
            ([placeholder]) => placeholder === featureId,
          )?.[1] ?? featureId,
      } satisfies LatestShape;
    }
  }

  const synced = yield* readShape({ _tag: "synced", base: source });
  // A Part Studio without parts has no model.
  if (synced === null) return null;
  return {
    modelId: synced.modelId,
    source: "synced",
    missing: draft.operations,
    included: [],
    outdated: [],
    missingValues: draft.variableChanges,
    outdatedValues: [],
    doubts: [
      ...refused,
      ...(checked === null
        ? []
        : [
            "Onshape also checked these changes on a temporary branch, but that shape is not here.",
          ]),
    ],
    idInShape: (featureId) => featureId,
  } satisfies LatestShape;
});
