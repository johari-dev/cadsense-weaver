import {
  CadAssemblyCheck,
  CadAssembly,
  type CadApplyInput,
  CadBatch,
  CadBatchFailure,
  CadBatchId,
  type CadBatchInput,
  type CadDiscardInput,
  CadManifest,
  type CadMergeInput,
  CadOtherPartsGone,
  CadOtherTabs,
  type CadPartStudioRef,
  CadLooksCheck,
  CadPartLook,
  CadPlaceablePart,
  CadPlacedCheck,
  CadShapeCheck,
  CadPlacedId,
  CadPlacedPart,
  type CadSetTargetInput,
  type CadSyncInput,
  type CadUpdateDraftResult,
  CadVariableStudio,
  type CadBatchState,
  type CadMismatch,
  type CadError,
  CadFeatureProblem,
  CadLocalError,
  CadRequestError,
  type CadPlacedOn,
  type CadThreadInput,
  type OnshapeError,
  NonNegativeInt,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  OnshapeVariableTable,
  OnshapeUserId,
  OnshapeWorkspaceId,
  ThreadId,
  CadDraftPreview,
  type CadDraftVerdict,
  type CadLocalRebuild,
  type CadLocalResult,
  OnshapeDocumentId,
  OnshapeApiVersion,
  type CadDraft,
} from "@t3tools/contracts";
import { changeableStudioOf } from "@t3tools/shared/cadVariables";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isNamedAfterVariable, shownName, templateOf } from "@t3tools/shared/cadNames";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import * as CadPartAndRobot from "../assembly/CadPartAndRobot.ts";
import * as CadPlacedSends from "../assembly/CadPlacedSends.ts";
import { type DraftBody, NewId } from "../assembly/draftBodies.ts";
import { readDefinition, readPieces } from "../assembly/readAssembly.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import { deletionKind } from "../local/previewBodies.ts";
import { misleadingProblem, sameJson } from "../mirror/featureList.ts";
import * as PartStudioReads from "../mirror/PartStudioReads.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { bodyFor, isAround } from "../models/partLooks.ts";
import * as CadModels from "../models/CadModels.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { mayUse, readUses, standsAlone, usersOf } from "../variableUsers.ts";
import {
  checkHoldable,
  checkHolds,
  fingerprintOf,
  type HoldFault,
  type HoldMove,
  isSameRobot,
} from "../mates/checkHolds.ts";
import { CanHold } from "../enabled.ts";
import { checkAssemblies } from "./assemblies.ts";
import { DrawnDraft, drawnDraft, fewerParts, partsGone } from "./partsGone.ts";
import { partsLeft } from "./partsLeft.ts";
import * as SizeChecks from "./SizeChecks.ts";
import * as BatchOnshape from "./BatchOnshape.ts";
import { isAsAnswered, isEdited, isJsonObject } from "./sameFeatureJson.ts";
import {
  findValueConflicts,
  hasAllExpressions,
  holdsValues,
  rowsToSend,
  sameRows,
  withValues,
} from "./tables.ts";
import {
  changesBetween,
  countParts,
  findBody,
  findPart,
  findTwice,
  isHoldable,
  type Insert,
  mayBeThere,
  unsureInsert,
} from "./placing.ts";
import { findFirstCauses, findNeeded } from "./firstCauses.ts";
import {
  afterSteps,
  changesOnlyParameters,
  type BatchStep,
  countMoves,
  diffFeatures,
  findMismatch,
  findsSomethingElse,
  findUnstored,
  holdsPlan,
  insertionIndex,
  lacksIds,
  lostPicks,
  mayBeIgnored,
  nameToSend,
  mayUndo,
  planBar,
  orderAfter,
  planSteps,
  restsOnIds,
  sameFeaturesButForIds,
  showsReferences,
  toSend,
} from "./featureDiff.ts";
import {
  afterSend,
  type CheckedMerge,
  matchesSend,
  type Sent,
  sentForTab,
} from "../mirror/afterSend.ts";
import { whyAsk } from "./whyAsk.ts";
import { listParts } from "../readGeometry.ts";

/** Server-only evidence for comparing the complete studio, including parts absent from the robot. */
export type BranchPreview = CadDraftPreview & { readonly partIds?: readonly string[] };
export type DraftStatus = CadLocalRebuild &
  Pick<CadLocalRebuilds.RebuildState, "picture"> & {
    readonly partPicture?: NonNullable<CadLocalRebuild["partPicture"]> & {
      readonly currentBase?: true;
    };
    readonly preview?: BranchPreview;
  };

/**
 * Sends a thread's draft to a temporary Onshape branch, checks it, then merges or discards it.
 * Only `merge` writes to the main workspace, and only these methods start any of it. An `apply` with
 * `mergesWhenClean` goes on to that merge by itself, as if the user had clicked it right after the check.
 */
export class CadBatches extends Context.Service<
  CadBatches,
  {
    /** A user sync must check past sends before accepting new feature ids into the base. */
    readonly sync: (input: CadSyncInput) => Effect.Effect<void, CadError>;
    /**
     * Says where a part goes that was never merged, or changes that. Refused while a batch is open, and
     * for good once one has landed.
     */
    readonly setTarget: (input: CadSetTargetInput) => Effect.Effect<CadUpdateDraftResult, CadError>;
    /** Also continues this draft's batch if it was cut off. */
    readonly apply: (input: CadApplyInput) => Effect.Effect<CadBatch, CadError>;
    /**
     * Merges the checked branch the user confirmed, and no other. When main has moved since the check,
     * applies the batch to a fresh branch instead, for the user to confirm again.
     */
    readonly merge: (input: CadMergeInput) => Effect.Effect<CadBatch, CadError>;
    /**
     * Takes back the yes to a merge that has not begun. The send still ends its check, and then the user has the
     * choice between Merge and Discard. Nothing is deleted, because others can have worked on the branch.
     */
    readonly stopSend: (input: CadBatchInput) => Effect.Effect<CadBatch, CadError>;
    /** Reads main to learn what became of a merge. Never sends one. */
    readonly checkMerge: (input: CadBatchInput) => Effect.Effect<CadBatch, CadError>;
    /** On a merged batch, only removes branches that were left behind. */
    readonly discard: (input: CadDiscardInput) => Effect.Effect<CadBatch, CadError>;
    /** Follows the local rebuild and fills gaps on a private temporary branch. */
    readonly watchDraft: (input: CadThreadInput) => Stream.Stream<DraftStatus>;
    /** Schedule the last agent edit even when no panel is watching. */
    readonly checkDraft: (
      input: CadThreadInput & { readonly draftRevision: number },
    ) => Effect.Effect<void>;
    /** A local read. Never opens a workspace or waits for the checker. */
    readonly currentVerdict: (
      input: CadThreadInput & { readonly draftRevision?: number },
    ) => Effect.Effect<CadDraftVerdict | null>;
    /** Observe the panel's answer without requesting a rebuild or opening a branch. */
    readonly previewStatus: (
      input: CadThreadInput,
      local?: CadLocalResult | null,
    ) => Stream.Stream<CadDraftPreview | null>;
    /** A completed part can still be missing a match to its occurrence in the assembly. */
    readonly previewFor: (
      threadId: ThreadId,
      draftRevision: number,
    ) => Stream.Stream<BranchPreview | null>;
    /** Serialize choosing a draft from the assembly with the user's send actions. */
    readonly betweenActions: <A, E, R>(
      threadId: ThreadId,
      work: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly latest: (input: CadThreadInput) => Stream.Stream<CadBatch | null, CadLocalError>;
    /** The user's last click, including the original sizes even after the draft refreshes.
     * These full feature lists stay on the server. Preview jobs have a separate store. */
    readonly lastSend: (input: CadThreadInput) => Effect.Effect<
      {
        readonly accountId: OnshapeUserId;
        readonly batch: CadBatch;
        readonly variableStudios: CadDraft["variableStudios"];
        readonly tabs: ReadonlyArray<Pick<Tab, "plan" | "baseFeatures" | "workingFeatures">>;
      } | null,
      CadLocalError
    >;
  }
>()("t3/cad/batch/CadBatches") {}

/** Past this the user gets to merge without seeing the shape. */
const SHAPE_TIMEOUT = Duration.minutes(2);
/** How long checks of later drafts leave Onshape to a click on Merge. An open card must not end them for good. */
const CARD_TIME = Duration.minutes(5);

const FACE_MAKERS_TIMEOUT = "30 seconds";

/** Onshape read the change and does not accept it. Any other refusal is about more than one change. */
const REFUSES_THE_CHANGE: ReadonlySet<number> = new Set([400, 422]);

/** A request whose answer was lost may still reach Onshape for a while. */
const LATE_REQUEST_MS = 30_000;

/** How often clients hear how far a batch is. A change of its state reaches them at once. */
const PROGRESS_EVERY_MS = 500;

const Features = Schema.Array(OnshapeFeature);
type Features = typeof Features.Type;

const Robot = Schema.Struct({
  sources: CadAssembly.fields.sources,
  pieces: CadAssembly.fields.pieces,
});
const Corner = Schema.Array(Schema.Finite);
const DrawnBody = Schema.Struct({
  partId: Schema.String,
  box: Schema.Struct({ min: Corner, max: Corner }),
  part: Schema.NullOr(CadPlaceablePart),
});
const SentLook = Schema.Struct({
  partId: Schema.String,
  name: CadPartLook.fields.name,
  color: CadPartLook.fields.color,
  /** It was so before, so main having it says nothing about a merge. */
  isAsBefore: Schema.Boolean,
});
const UnsureInsert = Schema.Struct({
  before: Schema.Array(Schema.String),
  parts: Schema.Array(Schema.Struct({ what: Schema.String, placedId: CadPlacedId })),
});

/** A batch with all it needs to go on after a restart, saved before every call that writes. */
const Single = Schema.Struct({
  /** Only in the document's separate preview file. Never accepted by a merge or discard. */
  previewThread: Schema.optionalKey(ThreadId),
  /** A drawing alone never authorizes a merge. Only a completed Send fills checked. */
  picture: Schema.optionalKey(
    Schema.Struct({
      microversionId: OnshapeMicroversionId,
      modelId: Schema.String,
      partIds: Schema.Array(Schema.String),
      /** Every row belonged to this studio and this immutable version. */
      listed: Schema.optionalKey(Schema.Literal(true)),
      /** The selected tab's complete answer, only for this version. Older previews lack it. */
      list: Schema.optionalKey(
        Schema.Struct({
          microversionId: OnshapeMicroversionId,
          features: Features,
          statuses: Schema.Record(OnshapeFeatureId, OnshapeFeatureStatus),
          isRolledToEnd: Schema.Boolean,
          details: Schema.optionalKey(BatchOnshape.ListDetails),
        }),
      ),
    }),
  ),
  formatVersion: Schema.Literals([1, 2]),
  /** Without what `published` works out from the rest. */
  batch: Schema.Struct(
    Struct.omit(CadBatch.fields, [
      "brokenSizes",
      "checkedBranch",
      "checkedModelId",
      "replacedBranchIds",
      "finishing",
      "queuedRevision",
      "canQueue",
    ]),
  ),
  accountId: OnshapeUserId,
  /** Of the lists. A version of Weaver that speaks another one starts over instead of going on. */
  apiVersion: Schema.String,
  /** The draft's two lists when the user clicked Apply. */
  baseFeatures: Features,
  workingFeatures: Features,
  /** As in `CadManifest`. */
  isRolledToEnd: Schema.optionalKey(Schema.Literal(true)),
  /** A local or indirect table has evaluated rows the edited studio cannot supply. */
  needsVariables: Schema.optionalKey(Schema.Boolean),
  /** The branch before the first step, which is main as it was at `checkedAgainst`. */
  start: Schema.NullOr(Features),
  /** The Variable Studios the draft has new values for. Absent when there are none. */
  tables: Schema.optionalKey(
    Schema.Struct({
      /** As the draft knew them when the user clicked Apply. */
      base: Schema.Array(CadVariableStudio),
      /** As they were on the branch before it was written to, which is as main had them. */
      start: Schema.NullOr(Schema.Array(CadVariableStudio)),
      /** The previous preview can still be returned briefly after its replacement. */
      previous: Schema.optionalKey(CadVariableStudio),
      isSent: Schema.Boolean,
      /** A write may be on its way, and its version is not known yet. Nothing more goes to that branch then. */
      isSending: Schema.optionalKey(Schema.Boolean),
      /** The other Part Studios that were looked at on this branch. Each look costs one of few reads. */
      checked: Schema.Array(
        Schema.Struct({
          tab: OnshapeElementId,
          /** Its rollback bar is not at the end, so nobody knows about the features below. */
          isRolledBack: Schema.Boolean,
          /** Absent before warnings were checked. */
          hasWarning: Schema.optionalKey(Schema.Boolean),
          /** It has the table and none of its features uses it. Absent in older records. */
          isUnaffected: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
  /** The parts that go on the assembly in `batch.plan.placed`. Absent when there are none. */
  places: Schema.optionalKey(
    Schema.Struct({
      parts: Schema.Array(CadPlacedPart),
      /** The draft's bodies as they were here. Empty when none of them is placed. */
      bodies: Schema.Array(DrawnBody),
      /** Whether the user saw the draft's parts as the draft makes them. */
      isWhole: Schema.Boolean,
      /** The assembly as the user knew it when they clicked Apply, and the version it was from. */
      seen: Robot,
      seenAt: OnshapeMicroversionId,
      /** As it was on the branch before anything was written to it, which is as main had it. */
      start: Schema.NullOr(Robot),
      /** They may be on this branch, whether Onshape answered or not. They never go on it again. */
      isSending: Schema.Boolean,
      /** By Onshape's id of every copy, on any branch, the part as it was sent. Found in main, they prove a merge. */
      inserted: Schema.Record(Schema.String, CadPlacedPart),
    }),
  ),
  /** For the names and colors in `batch.plan.partLooks`. Absent when there are none. */
  looks: Schema.optionalKey(
    Schema.Struct({
      /** The draft's bodies as they were here, to tell those of one feature apart. */
      bodies: Schema.Array(DrawnBody),
      /** They may be on this branch, whether Onshape answered or not. */
      isSending: Schema.Boolean,
      /** What each part had to be called and look like in main afterwards. */
      sent: Schema.Array(SentLook),
      /**
       * Of the last checked branch, once applying has started over: somebody may have merged that one by hand.
       * `isAll` when no name was missing on it.
       */
      earlier: Schema.optionalKey(
        Schema.Struct({ sent: Schema.Array(SentLook), isAll: Schema.Boolean }),
      ),
    }),
  ),
  /** Inserts of this batch and earlier ones that nobody heard back from. See `UnsureInsert`. */
  unsureInserts: Schema.optionalKey(Schema.Array(UnsureInsert)),
  /**
   * The user was asked about these pieces of main's assembly, with the list at that revision. Sending just that
   * again is the answer. After any other change of the list they are asked again, because undo can bring back
   * what they took away.
   */
  askedAbout: Schema.optionalKey(
    Schema.Struct({ revision: Schema.Int, pieceIds: Schema.Array(Schema.String) }),
  ),
  /** The same of all earlier batches. */
  earlierPlaces: Schema.optionalKey(Schema.Record(Schema.String, CadPlacedPart)),
  /** The revision that the draft's history had begun with when the user clicked Apply. */
  historySince: Schema.optionalKey(Schema.Int),
  /** The draft as it was drawn here when the user clicked. The user can go on editing meanwhile. */
  drawn: Schema.optionalKey(DrawnDraft),
  /** What earlier batches had to note for placed parts. Kept, because they may not have been able to. */
  earlierNewIds: Schema.optionalKey(Schema.Array(NewId)),
  /** The manifest's, when the user clicked Apply. */
  unseenReferences: CadManifest.fields.unseenReferences,
  /** How main's features rebuilt before this batch, as of the sync or the last branch. */
  statuses: Schema.Record(OnshapeFeatureId, OnshapeFeatureStatus),
  /** This batch moved the branch's rollback bar, so a bar off the end is not main's doing. */
  movedRollbackBar: Schema.Boolean,
  /** How many steps Onshape has answered. */
  landedSteps: Schema.Int,
  /**
   * The branch right after our last write, moves of its bar included. Null when Onshape did not say, absent
   * before the first one.
   */
  versionAfter: Schema.optionalKey(Schema.NullOr(OnshapeMicroversionId)),
  /** The version after each of our writes to this branch, null where Onshape did not say. */
  ownVersions: Schema.optionalKey(Schema.Array(Schema.NullOr(OnshapeMicroversionId))),
  /** Up to that version only we had worked on the branch, by its history, with that many of our writes. */
  historyRead: Schema.optionalKey(
    Schema.Struct({ version: OnshapeMicroversionId, writes: NonNegativeInt }),
  ),
  /**
   * The branch as our last write left it, or at the first look after that if Onshape did not say. Absent
   * before that look, and after another write.
   */
  firstSeen: Schema.optionalKey(OnshapeMicroversionId),
  /** When contact was lost while applying, or the latest it can have been. Absent once that is settled. */
  lostAt: Schema.optionalKey(Schema.Number),
  /** What it answered to each add and update, by Onshape's feature id. The check rests on these. */
  answers: Schema.optionalKey(Schema.Record(OnshapeFeatureId, OnshapeFeature)),
  /** The steps that are not on the branch, by their place. With any of these it can never be merged. */
  notApplied: Schema.optionalKey(
    Schema.Array(Schema.Struct({ index: Schema.Int, reason: Schema.NullOr(Schema.String) })),
  ),
  /** The branch as it passed its check. A merge accepts no other. */
  checked: Schema.NullOr(
    Schema.Struct({
      microversionId: OnshapeMicroversionId,
      features: Features,
      details: Schema.optionalKey(BatchOnshape.ListDetails),
      variableStudios: Schema.optionalKey(Schema.Array(CadVariableStudio)),
      variableTables: Schema.optionalKey(Schema.Array(OnshapeVariableTable)),
      problems: Schema.Array(CadFeatureProblem),
      assemblies: Schema.optionalKey(CadAssemblyCheck),
      otherPartsGone: Schema.optionalKey(CadOtherPartsGone),
      /** Nobody could compare the shape, nor tell whether a part is missing. */
      arePartsUnchecked: Schema.optionalKey(Schema.Literal(true)),
      alsoChanges: Schema.optionalKey(CadOtherTabs),
      placed: Schema.optionalKey(CadPlacedCheck),
      /** Of the whole robot, when a part of it is held. Onshape could say something else of that version later. */
      fingerprint: Schema.optionalKey(Schema.String),
      /** The model of the Part Studio as it was seen on the branch. Good to look at, and no proof of what main has. */
      modelId: Schema.optionalKey(Schema.String),
      partIds: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * Went on to an agreed merge without its shape, because nothing was going to be compared with it. Should the
       * merge not begin after all, the check goes over it again and brings the shape for the user.
       */
      isUnseen: Schema.optionalKey(Schema.Literal(true)),
      shape: Schema.optionalKey(CadShapeCheck),
      looks: Schema.optionalKey(CadLooksCheck),
    }),
  ),
  /** Saved before a branch is created. If the answer is lost, the branch is looked up by name. */
  creatingBranch: Schema.Boolean,
  /** Branches replaced because main moved, as Weaver left them, and any made twice, as they were made. */
  retiredBranches: Schema.Array(
    Schema.Struct({
      workspaceId: OnshapeWorkspaceId,
      microversionId: OnshapeMicroversionId,
      /** All that happened there is proven to be Weaver's, so it may go without anybody looking. */
      isProven: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** Every id Onshape gave this batch's features, on any branch. Found in main, they prove a merge. */
  createdFeatureIds: Schema.Array(OnshapeFeatureId),
  /**
   * The same of all earlier batches. Found in main, they say that this batch may add something a second
   * time, and nothing about its own merge.
   */
  earlierFeatureIds: Schema.optionalKey(Schema.Array(OnshapeFeatureId)),
  /** For each of all these, the draft's own id of the feature it was made for. */
  madeFor: Schema.optionalKey(Schema.Record(OnshapeFeatureId, OnshapeFeatureId)),
  /**
   * Main when a merge was first sent, null before that. While main is still that, no merge landed.
   * Kept when the plan starts over on a newer main, which may already hold the merge.
   */
  mergeSentAt: Schema.NullOr(OnshapeMicroversionId),
  /** When contact was lost during the last merge that got no answer. It stays, because it may still land. */
  mergeLostAt: Schema.optionalKey(Schema.Number),
  /**
   * So many of `ownVersions` are surely all that happened on the branch, because the history has shown just them
   * from its beginning. Only a merge that nobody looks at needs that.
   */
  provenWrites: Schema.optionalKey(Schema.Int),
  /**
   * The user has agreed to the merge of this plan, and nothing has come up since. `withState` drops it with every
   * state that asks for a decision. `rebuilds` is how often main has moved after a check of it.
   */
  agreed: Schema.optionalKey(
    Schema.Struct({
      /** Of one click. A later one on the same batch is another. */
      yesId: Schema.String,
      rebuilds: Schema.Int,
      /** Weaver read main again in that very click, so it is newer than what the user saw. */
      isResynced: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** Why it waits for the user instead. */
  asks: CadBatch.fields.asks,
  /** The version of main that Onshape said the merge made. Whatever others did since, it stays readable. */
  mergedAs: Schema.optionalKey(OnshapeMicroversionId),
  /** Main held the whole draft at this version. Cleared after local refresh and cleanup. */
  finishingAt: Schema.optionalKey(OnshapeMicroversionId),
});
// Only these fields belong to one Part Studio. Branch identity, history proof, tables,
// placement, agreement and merge state have one owner for the entire document.
const tabFields = [
  "baseFeatures",
  "workingFeatures",
  "needsVariables",
  "isRolledToEnd",
  "start",
  "looks",
  "historySince",
  "unseenReferences",
  "statuses",
  "movedRollbackBar",
  "landedSteps",
  "answers",
  "notApplied",
  "checked",
  "createdFeatureIds",
  "earlierFeatureIds",
  "madeFor",
] as const;
const Tab = Schema.Struct({
  ...Struct.pick(Single.fields, tabFields),
  ...Struct.pick(Single.fields.batch.fields, ["plan", "featureIds"]),
});
type Tab = typeof Tab.Type;
const SavedBatch = Schema.Struct({
  ...Single.fields,
  /** Exact table readback on this branch. No feature list or model is implied. */
  sizeBranch: Schema.optionalKey(OnshapeMicroversionId),
  sizeTabs: Schema.optionalKey(CadOtherTabs),
  undoSizeSend: Schema.optionalKey(CadBatchId),
  /** Back to draft removes the workspace, but the failed rebuild still describes this edit. */
  refusal: Schema.optionalKey(CadDraftPreview),
  siblings: Schema.optionalKey(Schema.Array(Tab)),
  /** A clean tab takes no part in this send, but a restored draft could add its features again. */
  inactiveTabs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        elementId: OnshapeElementId,
        earlierFeatureIds: Schema.Array(OnshapeFeatureId),
        madeFor: Single.fields.madeFor,
      }),
    ),
  ),
});
// A queued click is deliberately absent from the on-disk schema. It cannot survive a restart.
type Queued = { readonly selected: CadDraft; readonly others: readonly CadDraft[] };
type SavedBatch = typeof SavedBatch.Type & { readonly queued?: Queued };

const partOf = (saved: SavedBatch): Tab => ({
  ...Struct.pick(saved, tabFields),
  plan: saved.batch.plan,
  featureIds: saved.batch.featureIds,
});

/** The selected plan only names the other tabs and counts their changes. A restored copy
 * can have the same revision and counts but different edits on one of those tabs. */
const samePreviewInputs = (
  saved: SavedBatch,
  next: SavedBatch,
  purpose: "reuse" | "refusal" = "reuse",
) => {
  const sameTab = (a: Tab, b: Tab) =>
    a.historySince === b.historySince &&
    a.isRolledToEnd === b.isRolledToEnd &&
    sameJson(a.plan, b.plan) &&
    sameJson(a.baseFeatures, b.baseFeatures) &&
    sameJson(a.workingFeatures, b.workingFeatures) &&
    sameJson(a.unseenReferences, b.unseenReferences) &&
    // Reusing a workspace requires the earlier Send IDs. A raw draft lacks those IDs.
    (purpose === "refusal" || sameJson(a.earlierFeatureIds ?? [], b.earlierFeatureIds ?? []));
  const before = saved.siblings ?? [];
  const after = next.siblings ?? [];
  const previous = partOf(saved);
  const { plan } = previous;
  // Undo can restore exactly the same shared sizes. Only the local edit counter
  // may differ, never the history, base, table contents, or another tab's work.
  const restored =
    before.length === 0 &&
    plan.variableChanges?.length &&
    !plan.operations.length &&
    !plan.partLooks?.length &&
    !plan.placed &&
    plan.draftRevision < next.batch.plan.draftRevision;
  return (
    saved.accountId === next.accountId &&
    saved.apiVersion === next.apiVersion &&
    before.length === after.length &&
    sameTab(
      restored
        ? { ...previous, plan: { ...plan, draftRevision: next.batch.plan.draftRevision } }
        : previous,
      partOf(next),
    ) &&
    before.every((tab, index) => sameTab(tab, after[index]!)) &&
    sameJson(saved.tables?.base, next.tables?.base)
  );
};

/** Exchange just the tab-local fields. Exchanging twice restores the selected tab. */
const atTab = (saved: SavedBatch, index: number): SavedBatch => {
  const siblings = saved.siblings!;
  const { plan, featureIds, ...part } = siblings[index]!;
  return {
    ...Struct.omit(saved, tabFields),
    ...part,
    batch: { ...saved.batch, plan, featureIds },
    siblings: siblings.with(index, partOf(saved)),
  };
};

/**
 * What Onshape answered to one step, added to a file of its own as soon as it is known. Saving the
 * whole batch each time would write gigabytes for a few hundred steps. The next full save holds them all.
 */
const StepRecord = Schema.Struct({
  batchId: CadBatchId,
  branchId: OnshapeWorkspaceId,
  tab: Schema.optionalKey(OnshapeElementId),
  /** The branch right after it, or null when Onshape did not say. */
  version: Schema.NullOr(OnshapeMicroversionId),
  /** Its place among the steps. Records count only in order, each right after the one before. */
  index: Schema.Int,
  result: Schema.Union([
    /** Not a step of its own. It comes before the step with this place, or after the last one. */
    Schema.TaggedStruct("bar-moved", {}),
    Schema.TaggedStruct("added", { placeholder: OnshapeFeatureId, answer: OnshapeFeature }),
    Schema.TaggedStruct("updated", { answer: OnshapeFeature }),
    Schema.TaggedStruct("deleted", {}),
    /** Onshape refused it, or it needs one that was refused. */
    Schema.TaggedStruct("not-applied", { reason: Schema.NullOr(Schema.String) }),
  ]),
});
type StepRecord = typeof StepRecord.Type;
const StepRecordJson = Schema.fromJsonString(StepRecord);
const encodeRecord = Schema.encodeEffect(StepRecordJson);
const decodeRecord = Schema.decodeUnknownOption(StepRecordJson);

/** After so many of our writes the history is looked at. A step can take a few more before the next one. */
const WRITES_PER_LOOK = BatchOnshape.HISTORY_LENGTH - 10;

/** So many writes since the last look that the history could not show them all. An older version made no looks. */
const isLookOverdue = ({ ownVersions = [], historyRead }: SavedBatch) =>
  !ownVersions.includes(null) &&
  ownVersions.length - (historyRead?.writes ?? 0) >= BatchOnshape.HISTORY_LENGTH;
/** After a write of ours that the history showed right after the one before. */
const lookedAt = (saved: SavedBatch, version: OnshapeMicroversionId | null): SavedBatch =>
  version === null || saved.ownVersions === undefined
    ? saved
    : { ...saved, historyRead: { version, writes: saved.ownVersions.length } };

const isAllProven = ({ ownVersions = [], provenWrites = 0 }: SavedBatch) =>
  !ownVersions.includes(null) && provenWrites === ownVersions.length;
/** `after` more writes that the history has shown alone, one after the other. Proves nothing about those before. */
const withProof = (before: SavedBatch, after: SavedBatch): SavedBatch =>
  isAllProven(before) ? { ...after, provenWrites: after.ownVersions?.length ?? 0 } : after;

/** Whether these entries of a history, the newest first, follow each other from `since` on without a gap. */
const isChain = (
  entries: ReadonlyArray<{
    readonly microversionId: OnshapeMicroversionId;
    readonly before: OnshapeMicroversionId | null;
  }>,
  since: OnshapeMicroversionId | null,
) => entries.every(({ before }, at) => before === (entries[at + 1]?.microversionId ?? since));

/**
 * After a look at the history. An entry that is not ours can still be a side of our own write, so the batch goes on.
 * Then nothing is proven though, and never again on this branch, because the next look begins after it.
 */
const looked = (
  saved: SavedBatch,
  { isExact, ...historyRead }: { version: OnshapeMicroversionId; writes: number; isExact: boolean },
): SavedBatch => ({
  ...saved,
  historyRead,
  ...(isExact &&
    (saved.provenWrites ?? 0) === (saved.historyRead?.writes ?? 0) && {
      provenWrites: historyRead.writes,
    }),
});

/** The batch after a write of ours. */
const wrote = (saved: SavedBatch, version: OnshapeMicroversionId | null): SavedBatch => ({
  ...saved,
  versionAfter: version,
  // An older version of Weaver wrote to the branch and did not note which versions came of it.
  ownVersions: [
    ...(saved.ownVersions ?? (saved.versionAfter === undefined ? [] : [null])),
    version,
  ],
});

/** The batch once that step is known. Unchanged by a record that is not its next one. */
const withRecord = (known: SavedBatch, record: StepRecord): SavedBatch => {
  if (record.tab !== undefined) {
    const index =
      known.siblings?.findIndex(({ plan }) => plan.source.elementId === record.tab) ?? -1;
    if (index < 0) return known;
    const { tab: _tab, ...one } = record;
    return atTab(withRecord(atTab(known, index), one), index);
  }
  const { firstSeen: _seen, ...saved } = known;
  const { batch, landedSteps } = saved;
  const { batchId, branchId, index, result, version } = record;
  const isNext =
    batchId === batch.batchId && branchId === batch.branchWorkspaceId && index === landedSteps;
  if (!isNext) return known;
  if (result._tag === "bar-moved") return wrote(saved, version);
  const counted = { ...saved, landedSteps: landedSteps + 1 };
  if (result._tag === "not-applied") {
    const { reason } = result;
    return { ...counted, notApplied: [...(saved.notApplied ?? []), { index, reason }] };
  }
  const next = wrote(counted, version);
  if (result._tag === "deleted") return next;
  const { answer } = result;
  const { featureId } = answer;
  const answered = { ...next, answers: { ...saved.answers, [featureId]: answer } };
  if (result._tag === "updated") return answered;
  return {
    ...answered,
    createdFeatureIds: [...saved.createdFeatureIds, featureId],
    madeFor: { ...saved.madeFor, [featureId]: result.placeholder },
    batch: {
      ...batch,
      featureIds: { ...batch.featureIds, [result.placeholder]: featureId },
    },
  };
};

const SavedBatchJson = Schema.fromJsonString(SavedBatch);
const decodeSaved = Schema.decodeEffect(SavedBatchJson);
const encodeSaved = Schema.encodeEffect(SavedBatchJson);

type PartsList = Effect.Success<ReturnType<typeof listParts>>;

/** Ends the work with a failed batch. */
class BatchStopped extends Schema.TaggedError<BatchStopped>()("BatchStopped", {
  failure: CadBatchFailure,
}) {}

type StopReason = Extract<CadBatchFailure, { readonly _tag: "stopped" }>["reason"];
const stopped = (
  reason: StopReason,
  mismatch: CadMismatch | null = null,
  /** The name of the placed part it is about. */
  part?: string,
) =>
  new BatchStopped({
    failure: {
      _tag: "stopped",
      reason,
      ...(mismatch === null ? {} : { mismatch }),
      ...(part !== undefined && { part }),
    },
  });

const isStopped = Schema.is(BatchStopped);
/** Not a history that Onshape refused or that cannot be read, which says nothing about anybody. */
const isForeignWork = (error: unknown): error is BatchStopped =>
  isStopped(error) && error.failure._tag === "stopped" && error.failure.reason === "branch-changed";

/** For so long Weaver asks again when Onshape still answers from before a write. */
const PATIENCE_MS = 20_000;
/**
 * Onshape can answer from before what it has just done, more so in a large document. Such an answer says nothing
 * about anybody else, so this asks again until it is there, and gives the last answer if it never is.
 */
const askAgain = Effect.fnUntraced(function* <A, E, R>(
  ask: Effect.Effect<A, E, R>,
  isFromBefore: (answer: A) => boolean,
) {
  const end = (yield* Clock.currentTimeMillis) + PATIENCE_MS;
  for (let wait = 250; ; wait = Math.min(wait * 2, 4_000)) {
    const answer = yield* ask;
    if (!isFromBefore(answer)) return answer;
    // At least twice, because one read of a large part can take longer than that.
    if (wait > 250 && (yield* Clock.currentTimeMillis) + wait > end) return answer;
    yield* Effect.sleep(wait);
  }
});
/** Stops with a reason of its own when the answer never comes. */
const untilConfirmed = <A, E, R>(
  ask: Effect.Effect<A, E, R>,
  isFromBefore: (answer: A) => boolean,
) =>
  askAgain(ask, isFromBefore).pipe(
    Effect.filterOrFail(
      (answer) => !isFromBefore(answer),
      () => stopped("not-confirmed"),
    ),
  );
/** A version of the branch that Weaver has written to since. Only an answer that names the new one proves that. */
const isBeforeOurs = (
  { batch, ownVersions = [] }: Pick<SavedBatch, "batch" | "ownVersions">,
  version: OnshapeMicroversionId,
) => {
  const known = [batch.checkedAgainst, ...ownVersions];
  const at = known.lastIndexOf(version);
  return at !== -1 && known.slice(at + 1).some((later) => later !== null);
};
/** Something on this computer failed, such as its disk. */
const isLocal = Schema.is(CadLocalError);
const isDocumentId = Schema.is(OnshapeDocumentId);

/** Turns Onshape's refusal of one step into the batch's failure. */
const rejected =
  (
    step: Extract<CadBatchFailure, { readonly _tag: "rejected" }>["step"],
    operationIndex: number | null = null,
  ) =>
  <A, E>(
    effect: Effect.Effect<A, E | BatchOnshape.OnshapeRejected>,
  ): Effect.Effect<A, E | BatchStopped> =>
    Effect.catchIf(effect, BatchOnshape.isRejected, ({ status, message }) =>
      Effect.fail(
        new BatchStopped({ failure: { _tag: "rejected", step, operationIndex, status, message } }),
      ),
    );

/** Whether a write that failed this way may still have taken effect. */
const mayHaveLanded = (error: OnshapeError | BatchOnshape.OnshapeRejected) =>
  (error._tag === "OnshapeUnavailableError" && error.maybeSent) ||
  // Both are found in the answer, so the call went through.
  error._tag === "OnshapeVersionMismatchError" ||
  error._tag === "OnshapeTooLargeError";

/** Applying was cut off before every step was answered. One may have landed all the same. */
const hasStepsLeft = (saved: SavedBatch) =>
  saved.start !== null &&
  (saved.tables?.isSent === false || saved.landedSteps < stepsOf(saved, saved.start).steps.length);

const valuesOf = ({ batch }: SavedBatch) => batch.plan.variableChanges ?? [];

/** The tables that get new values, as main had them and as they are to be. Main may have some already. */
const changedTables = (saved: SavedBatch) => {
  const start = saved.tables?.start ?? [];
  return withValues(start, valuesOf(saved)).flatMap((after, index) => {
    const before = start[index]!;
    return sameRows(before, after) ? [] : [{ before, after }];
  });
};

/**
 * Whether the branch has changed since we left it, although this Part Studio is as it was sent. So
 * someone has worked in another tab, and a merge would bring that along.
 */
const hasOtherWork = ({ firstSeen }: SavedBatch, now: OnshapeMicroversionId) =>
  firstSeen !== undefined && firstSeen !== now;

const hasAllLooks = ({ looks }: NonNullable<SavedBatch["checked"]>) =>
  (looks?.missing ?? []).length === 0;

/**
 * The same plan on a new branch, from main as it is by then. The old branch must not be merged. It is
 * kept with the version after our last write, so that cleaning up leaves it alone if anyone has changed
 * anything there since, in any tab. The check has only seen this Part Studio.
 */
const startedOver = (saved: SavedBatch): SavedBatch => {
  const { batch, versionAfter, retiredBranches, tables, places, looks, checked } = saved;
  const { branchWorkspaceId: workspaceId, checkedAgainst } = batch;
  // When Onshape did not name it, one that cannot match, because something was written since. The same when
  // nobody could look for work by others up to it: only the user may delete that.
  const microversionId = isLookOverdue(saved) ? checkedAgainst : (versionAfter ?? checkedAgainst);
  const {
    versionAfter: _version,
    ownVersions: _own,
    historyRead: _read,
    provenWrites: _proven,
    firstSeen: _seen,
    lostAt: _time,
    mergedAs: _merged,
    finishingAt: _cleanup,
    sizeBranch: _sizes,
    sizeTabs: _tabs,
    ...rest
  } = saved;
  return {
    ...rest,
    ...(saved.siblings && {
      siblings: saved.siblings.map((_, index) => {
        const { siblings: _others, ...one } = atTab(saved, index);
        return partOf(startedOver(one));
      }),
    }),
    batch: { ...batch, branchWorkspaceId: null, checkedAgainst: null, featureIds: {} },
    retiredBranches:
      workspaceId === null || microversionId === null
        ? retiredBranches
        : [
            ...retiredBranches,
            {
              workspaceId,
              microversionId,
              isProven: saved.ownVersions !== undefined && isAllProven(saved),
            },
          ],
    start: null,
    ...(tables && {
      tables: { ...tables, start: null, isSent: false, isSending: false, checked: [] },
    }),
    ...(places && { places: { ...places, start: null, isSending: false } }),
    ...(looks && {
      looks: {
        ...looks,
        isSending: false,
        sent: [],
        ...(checked && { earlier: { sent: looks.sent, isAll: hasAllLooks(checked) } }),
      },
    }),
    movedRollbackBar: false,
    landedSteps: 0,
    answers: {},
    notApplied: [],
    checked: null,
  };
};

/** For work the batch does not depend on. Defects count too: failing to clean up a folder is one. */
const logOnly =
  (message: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning(message, cause),
      ),
      // Only interruption is left, but its type still names the errors handled above.
      Effect.orDie,
    );

const requestError = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

/** Enough of a feature to show progress with. */
const nameOnly = ({
  featureId,
  featureType,
  name,
  suppressed,
}: OnshapeFeature): OnshapeFeature => ({
  featureId,
  featureType,
  name,
  ...(suppressed === undefined ? {} : { suppressed }),
});

/**
 * The batch as clients see it. While it is at work they get it again and again, so the plan's features
 * then come without what is in them.
 */
/** What is different in the Part Studio that the branch began with than at the user's last sync, by name. */
const changedByOthers = ({ baseFeatures, start }: SavedBatch): ReadonlyArray<string> =>
  changedSince(baseFeatures, start ?? []).map(shownName);

/** Those of `now` that are new or different, and those of `before` that are gone. */
const changedSince = (before: Features, now: Features): Features => {
  const isThere = new Set(idsOf(now));
  return [
    ...now.filter((one) => !isAsIn(before, one)),
    ...before.filter(({ featureId }) => !isThere.has(featureId)),
  ];
};
const isAsIn = (features: Features, one: Features[number]) => {
  const same = features.find(({ featureId }) => featureId === one.featureId);
  return same !== undefined && sameFeaturesButForIds([same], [one]);
};
/** Also one that was there before, and is edited or switched on again. */
const deletesParts = ({ operations }: CadBatch["plan"]) =>
  operations.some(
    (one) =>
      one._tag !== "delete-feature" &&
      one.feature.featureType === "deleteBodies" &&
      one.feature.suppressed !== true,
  );
/** Whether the user takes a feature out, and with it maybe the part that it made. */
const takesOutFeatures = ({ operations }: CadBatch["plan"]) =>
  operations.some(
    (one) =>
      one._tag === "delete-feature" ||
      (one._tag === "update-feature" && one.feature.suppressed === true),
  );
/** What others made of `start` and main does not have like that after the merge. */
const overwrittenIn = (
  main: Features,
  { start, theirs }: { readonly start: Features; readonly theirs: Features },
) => {
  const isTheirs = new Set(idsOf(theirs));
  const isInMain = new Set(idsOf(main));
  return changedSince(start, theirs).filter((one) =>
    isTheirs.has(one.featureId) ? !isAsIn(main, one) : isInMain.has(one.featureId),
  );
};

/** Of a check that found nothing to decide, what the user still gets to read. */
const saidOf = (
  checked: SavedBatch["checked"],
  siblings: SavedBatch["siblings"],
): NonNullable<CadBatch["agreed"]> => {
  const stillFailing = checked?.problems.length ?? 0;
  const missingLooks = checked?.looks?.missing.map(({ name }) => name) ?? [];
  return {
    ...((checked?.shape?._tag === "not-compared" ||
      siblings?.some((tab) => tab.checked?.shape?._tag === "not-compared")) && {
      isShapeUnsure: true,
    }),
    ...((checked?.arePartsUnchecked || siblings?.some((tab) => tab.checked?.arePartsUnchecked)) && {
      arePartsUnchecked: true,
    }),
    ...(stillFailing > 0 && { stillFailing }),
    ...(checked?.alsoChanges && { alsoChanges: checked.alsoChanges }),
    ...(missingLooks.length > 0 && { missingLooks }),
  };
};

const withoutModel = (saved: SavedBatch): SavedBatch => {
  if (saved.checked === null) return saved;
  const { modelId: _, partIds: __, ...checked } = saved.checked;
  return { ...saved, checked };
};

const published = ({
  sizeBranch,
  sizeTabs,
  batch,
  checked,
  retiredBranches,
  agreed,
  asks,
  siblings,
  queued,
}: SavedBatch): CadBatch => {
  const { mayBeInMain, ...rest } = batch;
  const { plan, state } = batch;
  const isAtWork = state._tag === "applying" || state._tag === "checking";
  const operations = isAtWork
    ? plan.operations.map((operation) =>
        operation._tag === "delete-feature"
          ? operation
          : { ...operation, feature: nameOnly(operation.feature) },
      )
    : plan.operations;
  return {
    ...rest,
    ...(queued && { queuedRevision: queued.selected.revision }),
    ...(mayBeInMain === true && !hasLanded(state) ? { mayBeInMain } : {}),
    plan: { ...plan, operations },
    checkedBranch: checked?.microversionId ?? sizeBranch ?? null,
    ...(checked?.modelId && { checkedModelId: checked.modelId }),
    ...(hasLanded(state) && checked?.modelId !== undefined && { hasBranchShape: true }),
    ...(checked?.isUnseen && { isUnseen: true }),
    ...(agreed && { agreed: sizeTabs ? { alsoChanges: sizeTabs } : saidOf(checked, siblings) }),
    ...(asks && state._tag === "ready-to-merge" && { asks }),
    replacedBranchIds: retiredBranches.map(({ workspaceId }) => workspaceId),
  };
};

/** New holes as they are on the branch, so that the panel can check where they landed. */
const addedHoles = ({ plan, featureIds }: SavedBatch["batch"]) =>
  plan.operations.flatMap((operation) => {
    if (operation._tag !== "add-feature") return [];
    const { feature } = operation;
    const featureId = featureIds[feature.featureId];
    return feature.featureType !== "hole" || feature.suppressed === true || featureId === undefined
      ? []
      : [{ ...feature, featureId }];
  });

const branchName = ({ batch, retiredBranches, previewThread }: SavedBatch) =>
  `weaver-${previewThread ? "preview-" : ""}${batch.batchId}-${retiredBranches.length + 1}`;

/** This batch's branches, each with its microversion when it passed its check, null if it has not. */
const branchesOf = ({ batch, checked, sizeBranch, retiredBranches }: SavedBatch) => [
  ...retiredBranches,
  ...(batch.branchWorkspaceId === null
    ? []
    : [
        {
          workspaceId: batch.branchWorkspaceId,
          microversionId: checked?.microversionId ?? sizeBranch ?? null,
          // Without that, no merge goes on by itself.
          isProven: true,
        },
      ]),
];

/** Why the merge that the user has agreed to waits for them after all, null when it does not. */
const whyAskAfter = (
  saved: SavedBatch,
  { isResynced, rebuilds }: NonNullable<SavedBatch["agreed"]>,
  checked: Extract<CadBatchState, { readonly _tag: "ready-to-merge" }>,
) => {
  const { batch, mergeSentAt, baseFeatures } = saved;
  const { plan, mayBeInMain, checkedAgainst } = batch;
  const fromOnshape = new Set(idsOf(baseFeatures));
  const found = whyAsk(plan, checked, {
    isBranchOwn: saved.ownVersions !== undefined && isAllProven(saved),
    isMainNewer: isResynced === true || checkedAgainst !== plan.source.microversionId,
    hasNewHole: addedHoles(batch).length > 0,
    namesOldPart: (plan.partLooks ?? []).some(({ madeBy }) => fromOnshape.has(madeBy)),
  });
  const isInDoubt = mayBeInMain === true || mergeSentAt !== null;
  // The mildest one, which the user answers with one more click, so it has to be the only one.
  if (found !== null && !(found === "others-changed" && isInDoubt)) return found;
  if (isInDoubt) return "earlier-merge" as const;
  return rebuilds > 1 ? ("main-keeps-moving" as const) : null;
};

/** It waits for the user, who has no shape to look at. */
const isReadyUnseen = ({ batch, checked }: SavedBatch) =>
  batch.state._tag === "ready-to-merge" && checked?.isUnseen === true;

const withoutYes = ({ agreed: _, queued: _queued, ...saved }: SavedBatch): SavedBatch => saved;

/** The states in which nobody has to decide anything. A yes from before holds for no other. */
const KEEPS_YES: ReadonlySet<CadBatchState["_tag"]> = new Set([
  "draft",
  "applying",
  "checking",
  "ready-to-merge",
  "merging",
  "merged-unverified",
  "merged",
  "merged-broken",
]);
const withState = (saved: SavedBatch, state: CadBatchState): SavedBatch => {
  // The reason is of one check, and the next one can find something else.
  const canContinue = state._tag === "interrupted" && state.during === "applying";
  const { asks: _, ...rest } = KEEPS_YES.has(state._tag) || canContinue ? saved : withoutYes(saved);
  return { ...rest, batch: { ...saved.batch, state } };
};

const idsOf = (features: ReadonlyArray<Pick<OnshapeFeature, "featureId">>) =>
  features.map(({ featureId }) => featureId);

/** The plan fitted onto the branch's starting point. Always the same for the same saved batch. */
const stepsOf = (saved: SavedBatch, start: Features) =>
  planSteps({
    base: saved.baseFeatures,
    main: start,
    operations: saved.batch.plan.operations,
  });

/** The steps that are on the branch. */
const appliedSteps = (saved: SavedBatch, start: Features) => {
  const missing = new Set(saved.notApplied?.map(({ index }) => index));
  const { steps } = stepsOf(saved, start);
  return steps.slice(0, saved.landedSteps).filter((_, index) => !missing.has(index));
};

const isMerged = (state: CadBatchState) =>
  state._tag === "merged" || state._tag === "merged-broken";

const hasLanded = (state: CadBatchState) => isMerged(state) || state._tag === "merged-unverified";

const isBroken = (status: OnshapeFeatureStatus) => status === "ERROR" || status === "UNKNOWN";

/** Onshape drops a pick whose geometry is gone, builds the rest, and still reports `OK`. */
const lostPickProblem = (
  feature: OnshapeFeature,
  operationIndex: number | null,
  parameterId: string | null,
): CadFeatureProblem => ({
  featureId: feature.featureId,
  name: shownName(feature),
  featureType: feature.featureType,
  status: "ERROR",
  reason: "Onshape cannot find something this feature is attached to.",
  parameterId,
  operationIndex,
  brokenBefore: false,
});

/**
 * The written features that lost a pick, although Onshape may call them `OK`. Both its answer to the
 * write and the branch as it is now have to show that about the same pick, because it sometimes leaves
 * out ids for no reason.
 */
const lostIn = (saved: SavedBatch, start: Features, now: Features, isAllLostInStart = false) => {
  const { batch, answers = {}, baseFeatures } = saved;
  // Then main's list cannot tell what was lost before.
  const isStartUnread = lacksIds(start) && !isAllLostInStart;
  const present = new Map(now.map((feature) => [feature.featureId, feature]));
  return appliedSteps(saved, start).flatMap((step) => {
    if (step._tag === "delete") return [];
    const { featureId } = step._tag === "add" ? step.feature : step.to;
    const id = batch.featureIds[featureId] ?? featureId;
    const [answer, feature] = [answers[id], present.get(id)];
    if (answer === undefined || feature === undefined) return [];
    const isEdit = step._tag === "update";
    const base = baseFeatures.find((one) => one.featureId === featureId);
    const edit = isEdit && base !== undefined && !isStartUnread ? { ...step, base } : null;
    const lostNow = new Set(lostPicks(feature, edit).map(({ path }) => path.join()));
    const lost = lostPicks(answer, edit).find(({ path }) => lostNow.has(path.join()));
    return lost === undefined
      ? []
      : [{ featureId: id, parameterId: lost.parameterId, isNew: step._tag === "add" }];
  });
};

/** How long a request may still arrive whose answer was lost then. All of it when nobody knows when. */
const lateFor = Effect.fnUntraced(function* (lostAt: number | undefined) {
  if (lostAt === undefined) return LATE_REQUEST_MS;
  // The clock may have been set back since.
  const since = Math.max(0, (yield* Clock.currentTimeMillis) - lostAt);
  return Math.max(0, LATE_REQUEST_MS - since);
});

/** Contact is lost, at the latest now. Applying may go on from an earlier loss that is not settled. */
const cutOff = (saved: SavedBatch, during: "applying" | "merging", now: number): SavedBatch => ({
  ...withState(saved, { _tag: "interrupted", during }),
  ...(during === "merging" ? { mergeLostAt: now } : { lostAt: saved.lostAt ?? now }),
});

/** What another version of Weaver saved can be in another version of Onshape's API. */
const isOfThisApp = ({ apiVersion }: { readonly apiVersion: string }) =>
  apiVersion === OnshapeApiVersion.literal;

const MAY_BE_OVER: ReadonlySet<StopReason> = new Set([
  "picks-unreadable",
  "too-few-bar-moves",
  "not-confirmed",
]);

/** It stopped partway for a reason that may be over, so applying the same draft again goes on from there. */
const isCutOff = (state: CadBatchState) =>
  (state._tag === "interrupted" && state.during === "applying") ||
  (state._tag === "failed" &&
    (state.failure._tag === "onshape" ||
      (state.failure._tag === "other-part-studio" && state.failure.problems.length === 0) ||
      (state.failure._tag === "stopped" && MAY_BE_OVER.has(state.failure.reason))));

const blocks = ({ status, brokenBefore }: CadFeatureProblem) => isBroken(status) && !brokenBefore;

/** The changes that never reached the branch, as problems. */
const notAppliedIn = (saved: SavedBatch): ReadonlyArray<CadFeatureProblem> => {
  const { notApplied = [], start, baseFeatures } = saved;
  if (start === null) return [];
  const { steps } = stepsOf(saved, start);
  return notApplied.flatMap(({ index, reason }) => {
    const step = steps[index];
    if (step === undefined) return [];
    const feature =
      step._tag === "add"
        ? step.feature
        : step._tag === "update"
          ? step.to
          : baseFeatures.find(({ featureId }) => featureId === step.featureId);
    if (feature === undefined) return [];
    const { featureId, featureType } = feature;
    const { operationIndex } = step;
    const problem = { featureId, name: shownName(feature), featureType, reason, operationIndex };
    return [{ ...problem, status: "ERROR", parameterId: null, brokenBefore: false }];
  });
};

/** Says which problems are only consequences, and puts the first causes first, in build order. */
const withFirstCauses = (
  { batch, workingFeatures }: SavedBatch,
  now: Features,
  problems: ReadonlyArray<CadFeatureProblem>,
  /** Changes that are not on the branch. What counts there is what they were meant to be. */
  notApplied: ReadonlySet<OnshapeFeatureId>,
): ReadonlyArray<CadFeatureProblem> => {
  const failed = new Set(problems.filter(blocks).map(({ featureId }) => featureId));
  if (failed.size === 0) return problems;
  // In the branch's build order, with each feature that is not there where it was to go.
  const features = [...now];
  const { featureIds } = batch;
  for (const drafted of workingFeatures) {
    const id = featureIds[drafted.featureId] ?? drafted.featureId;
    const place = features.findIndex(({ featureId }) => featureId === id);
    if (place === -1) {
      const at = insertionIndex({
        working: workingFeatures,
        current: idsOf(features),
        featureIds,
        placeholder: drafted.featureId,
      });
      features.splice(at, 0, toSend(drafted, featureIds));
    } else if (notApplied.has(id)) features[place] = toSend(drafted, featureIds);
  }
  const causes = findFirstCauses(features, failed);
  const place = new Map(features.map(({ featureId }, index) => [featureId, index]));
  const rank = ({ featureId, causedBy }: CadFeatureProblem) =>
    (place.get(featureId) ?? 0) +
    (causedBy === null || causedBy === undefined ? 0 : features.length);
  return problems
    .map((problem) => ({ ...problem, causedBy: causes.get(problem.featureId) ?? null }))
    .toSorted((left, right) => rank(left) - rank(right));
};

/** What only a person can judge, said before they merge. */
const findDoubts = (
  saved: SavedBatch,
  start: Features,
  now: Features,
): ReadonlyArray<CadFeatureProblem> => {
  const { batch, baseFeatures, answers = {} } = saved;
  const before = new Map(start.map((feature) => [feature.featureId, feature]));
  const synced = new Map(baseFeatures.map((feature) => [feature.featureId, feature]));
  const doubt = (feature: OnshapeFeature, operationIndex: number | null, reason: string) => {
    const { featureId, featureType } = feature;
    const problem = { featureId, name: shownName(feature), featureType, operationIndex, reason };
    return { ...problem, status: "WARNING", parameterId: null, brokenBefore: false } as const;
  };
  const isMainUnread = lacksIds(start);
  const unseen = saved.unseenReferences ?? {};
  const written = appliedSteps(saved, start).flatMap((step) => {
    if (step._tag === "add") return [];
    const to = step._tag === "update" ? step.to : null;
    const featureId = step._tag === "update" ? step.to.featureId : step.featureId;
    const [base, main, answer] = [synced.get(featureId), before.get(featureId), answers[featureId]];
    if (base === undefined || main === undefined) return [];
    const isIgnored = step._tag === "update" && answer !== undefined && mayBeIgnored(step, answer);
    const reasons = [
      ...(isIgnored ? ["Onshape may not have taken this change."] : []),
      ...(mayUndo(base, main, to, { isMainUnread, unseen })
        ? ["Someone may have changed what this was attached to, and merging would undo that."]
        : []),
    ];
    return reasons.length === 0
      ? []
      : [doubt(answer ?? main, step.operationIndex, reasons.join(" "))];
  });
  const touched = new Set([...Object.keys(answers), ...Object.values(batch.featureIds)]);
  const leftAlone = now.flatMap((feature) => {
    const old = touched.has(feature.featureId) ? undefined : before.get(feature.featureId);
    return old !== undefined && findsSomethingElse(old, feature)
      ? [doubt(feature, null, "What it is attached to may have changed.")]
      : [];
  });
  return [...written, ...leftAlone];
};

const holdsCreatedFeature = (saved: SavedBatch, main: Features) => {
  const created = new Set(saved.createdFeatureIds);
  return main.some(({ featureId }) => created.has(featureId));
};

/** Every id Onshape gave the part's features, in this batch and those before it. */
const partFeatureIds = (
  saved:
    | Pick<Tab, "earlierFeatureIds" | "createdFeatureIds">
    | NonNullable<SavedBatch["inactiveTabs"]>[number],
) =>
  "createdFeatureIds" in saved
    ? [...(saved.earlierFeatureIds ?? []), ...saved.createdFeatureIds]
    : saved.earlierFeatureIds;

type Earlier = Pick<SavedBatch, "earlierFeatureIds" | "madeFor" | "baseFeatures">;

/** What an earlier batch put into main, and this draft would add again. Someone may have restored it there. */
const addedBefore = (
  { earlierFeatureIds, madeFor = {}, baseFeatures }: Earlier,
  operations: SavedBatch["batch"]["plan"]["operations"],
  main: Features,
) => {
  const earlier = new Set(earlierFeatureIds);
  const known = new Set(idsOf(baseFeatures));
  // A variable's feature is the same one whether or not it was sent with a `#`.
  const labelOf = (feature: OnshapeFeature) =>
    shownName(isNamedAfterVariable(feature) ? { ...feature, name: templateOf(feature) } : feature);
  const labelAsSent = (feature: OnshapeFeature) =>
    labelOf({ ...feature, name: nameToSend(feature, baseFeatures) });
  return main.flatMap((one): ReadonlyArray<CadFeatureProblem> => {
    const { featureId, featureType } = one;
    const name = shownName(one);
    if (!earlier.has(featureId) || known.has(featureId)) return [];
    // The name tells it when the draft was made anew. The draft's own id does when someone has renamed it
    // in Onshape.
    const operationIndex = operations.findIndex(
      (operation) =>
        operation._tag === "add-feature" &&
        (labelAsSent(operation.feature) === labelOf(one) ||
          operation.feature.featureId === madeFor[featureId]),
    );
    if (operationIndex === -1) return [];
    const reason = "An earlier send already put this into the main workspace.";
    const problem = { featureId, name, featureType, reason, operationIndex };
    return [{ ...problem, status: "ERROR", parameterId: null, brokenBefore: false }];
  });
};

type Workspace = Pick<CadPartStudioRef, "documentId" | "workspaceId">;
const isSameWorkspace = (one: Workspace, other: Workspace) =>
  one.documentId === other.documentId && one.workspaceId === other.workspaceId;
/** Every workspace of a document has the same element ids. */
const isSamePart = (one: CadPartStudioRef, other: CadPartStudioRef) =>
  isSameWorkspace(one, other) && one.elementId === other.elementId;

/** Match the previous send by Part Studio even after the user selected a different tab. */
const previousTab = (saved: SavedBatch, source: CadPartStudioRef) => {
  if (isSamePart(saved.batch.plan.source, source)) return saved;
  const at = saved.siblings?.findIndex(({ plan }) => isSamePart(plan.source, source)) ?? -1;
  if (at >= 0) return atTab(saved, at);
  if (!isSameWorkspace(saved.batch.plan.source, source)) return undefined;
  return saved.inactiveTabs?.find((tab) => tab.elementId === source.elementId);
};

const withEarlierTabs = (part: SavedBatch, previous: SavedBatch | null): SavedBatch => {
  if (!previous || !isSameWorkspace(previous.batch.plan.source, part.batch.plan.source))
    return part;
  const byTab = new Map(previous.inactiveTabs?.map((tab) => [tab.elementId, tab]));
  for (const tab of [partOf(previous), ...(previous.siblings ?? [])]) {
    const { elementId } = tab.plan.source;
    const earlierFeatureIds = partFeatureIds(tab);
    if (earlierFeatureIds.length)
      byTab.set(elementId, {
        elementId,
        earlierFeatureIds,
        ...(tab.madeFor && { madeFor: tab.madeFor }),
      });
  }
  const take = ({ elementId }: CadPartStudioRef) => {
    const tab = byTab.get(elementId);
    if (!tab) return {};
    byTab.delete(elementId);
    const { elementId: _, ...earlier } = tab;
    return earlier;
  };
  const selected = take(part.batch.plan.source);
  const siblings = part.siblings?.map((tab) => ({ ...tab, ...take(tab.plan.source) }));
  return {
    ...part,
    ...selected,
    ...(siblings && { siblings }),
    ...(byTab.size && { inactiveTabs: [...byTab.values()] }),
  };
};

/** The batch was made from a draft of this Part Studio at this microversion. */
const isFrom = ({ batch: { plan } }: SavedBatch, source: CadPartStudioRef) =>
  isSamePart(plan.source, source) && plan.source.microversionId === source.microversionId;

/** Weaver sent a merge, or the branch holds new features and someone may have merged it by hand. */
const mayBeMerged = ({ createdFeatureIds, mergeSentAt, places, looks, siblings }: SavedBatch) =>
  siblings?.some((tab) => tab.createdFeatureIds.length || tab.looks?.sent.length) === true ||
  mergeSentAt !== null ||
  createdFeatureIds.length > 0 ||
  insertedIn(places).length > 0 ||
  (looks?.sent.length ?? 0) > 0;

/** What this batch and those before it made of the draft's own features. */
const newIdsOf = ({
  createdFeatureIds,
  madeFor = {},
  historySince: since,
  earlierNewIds = [],
}: SavedBatch): ReadonlyArray<NewId> => [
  ...earlierNewIds,
  ...createdFeatureIds.flatMap((to) => {
    const from = madeFor[to];
    return from === undefined || since === undefined ? [] : [{ since, from, to }];
  }),
];

/** The ids of the copies that this batch put on any branch. */
const insertedIn = (places: SavedBatch["places"]) => Object.keys(places?.inserted ?? {});

const planIn = ({ batch, baseFeatures, checked }: SavedBatch, main: Features) => ({
  base: baseFeatures,
  operations: batch.plan.operations,
  checked: checked?.features ?? [],
  main,
  featureIds: batch.featureIds,
});

const isShownIn = (saved: SavedBatch, main: Features) => {
  const { start } = saved;
  const sent = start === null ? [] : afterSteps(start, stepsOf(saved, start).steps);
  return showsReferences({ ...planIn(saved, main), sent });
};

/** Whether main holds everything the draft asked for, as it was on the checked branch. */
const isAllInMain = (saved: SavedBatch, main: Features) =>
  saved.checked !== null && holdsPlan(planIn(saved, main));

/** For a merge that main has: until somebody has looked, its parts may lack what they were sent. */
const looksInDoubt = ({ batch: { plan } }: SavedBatch) =>
  (plan.partLooks ?? []).length > 0 ? ({ lacksLooks: true } as const) : {};
/** The same for what holds the new parts. */
const hasHolds = ({ places }: SavedBatch) =>
  places?.parts.some(({ hold }) => hold !== undefined) === true;
const holdsInDoubt = (saved: SavedBatch) =>
  hasHolds(saved) ? ({ lacksHolds: true } as const) : {};
const inDoubt = (saved: SavedBatch) => ({ ...looksInDoubt(saved), ...holdsInDoubt(saved) });

/** Whether a part is called and looks as it was sent. */
const hasLook = (parts: ReadonlyArray<BatchOnshape.OnshapePart>, look: typeof SentLook.Type) => {
  const part = parts.find(({ partId }) => partId === look.partId);
  return (
    part !== undefined &&
    (look.name === undefined || look.name === part.name) &&
    (look.color === undefined || sameJson(look.color, part.color))
  );
};

/** Which of the copies this batch made are on main's assembly. `unclear` when it could not be read. */
type PlacedInMain = ReadonlyMap<string, CadPlacedPart> | "unclear";

/**
 * Whether a merge whose answer was lost did land. Ids Onshape made for this batch reach main no other
 * way. Without any, main must hold the whole result; less than that proves nothing. `unclear` when all
 * that is missing is a look at the draft's values, its parts' names, or the sketch references it changed.
 */
const didLand = (
  saved: SavedBatch,
  main: Features,
  hasValues: boolean | "unclear",
  placed: PlacedInMain,
): boolean | "unclear" => {
  if (saved.createdFeatureIds.length > 0) return holdsCreatedFeature(saved, main);
  if (insertedIn(saved.places).length > 0) return placed === "unclear" ? placed : placed.size > 0;
  if (saved.start === null || saved.checked === null) return false;
  // A branch that differs from its start by ids alone, or not at all, leaves nothing to recognize.
  const isChanged =
    saved.siblings?.some(
      (tab) =>
        tab.start &&
        tab.checked &&
        (!sameFeaturesButForIds(tab.start, tab.checked.features) ||
          tab.looks?.sent.some((look) => !look.isAsBefore)),
    ) === true ||
    changedTables(saved).length > 0 ||
    saved.looks?.sent.some(({ isAsBefore }) => !isAsBefore) === true ||
    !sameFeaturesButForIds(saved.start, saved.checked.features);
  if (!isChanged || hasValues === false || !isAllInMain(saved, main)) return false;
  return hasValues === "unclear" ? hasValues : isShownIn(saved, main);
};

/** A warning that Onshape gives no reason for, with where its feature came out other than here. */
const withPlace = (
  problem: CadFeatureProblem,
  shape: CadShapeCheck | undefined,
): CadFeatureProblem => {
  if (problem.reason !== null || problem.brokenBefore || shape?._tag !== "differs") return problem;
  const place = shape.places.find(({ featureIds }) => featureIds.includes(problem.featureId));
  if (place === undefined) return problem;
  const at = place.min.map((low, axis) => Math.round((low + place.max[axis]!) * 5_000) / 10);
  const reason = `Onshape gave no reason, but its shape differs from the one built here around (${at.join(", ")}) mm.`;
  return { ...problem, reason };
};

const make = Effect.gen(function* () {
  const canHold = yield* CanHold;
  /** A batch can be from a Weaver that holds parts, and this one does not. */
  const maySend = (saved: SavedBatch) => canHold || !hasHolds(saved);
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const mirror = yield* CadMirror.CadMirror;
  const together = yield* CadPartAndRobot.CadPartAndRobot;
  const models = yield* CadModels.CadModels;
  const rebuilds = yield* CadLocalRebuilds.CadLocalRebuilds;
  const placedSends = yield* CadPlacedSends.CadPlacedSends;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const sizes = yield* SizeChecks.make.pipe(Effect.orDie);
  // Only this live click can authorize checking after merge. Recovery cannot reconstruct a click.
  const sizeClicks = new WeakMap<NonNullable<SavedBatch["agreed"]>, () => boolean>();
  const sizeClick = (saved: SavedBatch) =>
    !!saved.agreed && sizeClicks.get(saved.agreed)?.() === true;
  const failedSizes = (
    checks: Effect.Success<ReturnType<typeof readChecks>>,
    threadId: ThreadId,
    saved: SavedBatch,
  ) =>
    [...checks.values()].find(
      (check) =>
        check.threadId === threadId &&
        check.accountId === saved.accountId &&
        isSamePart(check.source, saved.batch.plan.source) &&
        check.features?.length,
    );
  const readChecks = () => SubscriptionRef.get(sizes.records);
  const timed = <A, E, R>(step: string, work: Effect.Effect<A, E, R>) =>
    Effect.timed(work).pipe(
      Effect.tap(([elapsed]) =>
        Effect.logInfo("CAD size Send", { [step]: Math.round(Duration.toMillis(elapsed)) }),
      ),
      Effect.map(([, result]) => result),
    );

  type Ref = SubscriptionRef.SubscriptionRef<SavedBatch | null>;
  const refs = new Map<ThreadId, Ref>();
  const loading = yield* KeyedLock.make<ThreadId>();
  /** Held by one user action at a time. Background work is kept apart from them by the batch's state. */
  const actions = yield* KeyedLock.make<ThreadId>();

  const batchesDir = path.join(stateDir, "cad-batches");
  const fileOf = (threadId: ThreadId) =>
    path.join(batchesDir, `${encodeURIComponent(threadId)}.json`);

  const previewsDir = path.join(stateDir, "cad-previews");
  const previewFile = (documentId: OnshapeDocumentId) =>
    path.join(previewsDir, documentId + ".json");
  // A retired picture is for display only. Send and cleanup only open workspace records.
  const pictureFile = (threadId: ThreadId) =>
    path.join(previewsDir, encodeURIComponent(threadId) + ".picture.json");
  const recordsOf = (file: string) => file.replace(/\.json$/, ".steps.jsonl");

  const storageFailed = (cause: unknown) =>
    Effect.logError("Could not read or save a CAD batch", { cause }).pipe(
      Effect.andThen(Effect.fail(requestError("storage-failed"))),
    );

  /** A file that cannot be read is an error, never "no batch": it may be the only record of a branch. */
  const load = Effect.fn("CadBatches.load")(function* (file: string) {
    if (!(yield* fs.exists(file))) return null;
    const lastFull = yield* Effect.flatMap(fs.readFileString(file), decodeSaved);
    const records = recordsOf(file);
    const lines = (yield* fs.exists(records))
      ? (yield* fs.readFileString(records)).split("\n")
      : [];
    // A line cut off by a crash cannot be read, so its step counts as unanswered.
    const saved = lines.reduce((known, line) => {
      const record = decodeRecord(line);
      return Option.isSome(record) ? withRecord(known, record.value) : known;
    }, lastFull);
    const now = yield* Clock.currentTimeMillis;
    const asLeft = (): SavedBatch => {
      switch (saved.batch.state._tag) {
        // The process that was doing this is gone, at the latest now.
        case "applying":
        case "checking": {
          return cutOff(withoutYes(saved), "applying", now);
        }
        case "merging":
          return cutOff(saved, "merging", now);
        // It ended right before the merge. Nobody can know what has happened since, so the user looks again.
        case "ready-to-merge":
          return saved.checked?.isUnseen
            ? cutOff(withoutYes(saved), "applying", now)
            : withoutYes(saved);
        case "interrupted":
          return withoutYes(saved);
        default:
          return saved;
      }
    };
    const left = asLeft();
    if (isOfThisApp(left) || !isCutOff(left.batch.state)) return left;
    const failure = { _tag: "stopped", reason: "other-app" } as const;
    return withState(left, { _tag: "failed", failure });
  }, Effect.catch(storageFailed));

  /**
   * Parts that were placed on an assembly are of features by the draft's own ids, also those that this does not
   * send. Whenever it comes, it is in time, so it is only tried again, and never in the way of a send.
   */
  const noteNewIds = (threadId: ThreadId, saved: SavedBatch) => {
    const newIds = newIdsOf(saved);
    return newIds.length === 0
      ? Effect.void
      : placedSends
          .rename({ threadId, newIds })
          .pipe(logOnly("Could not note the new ids of features for placed parts"));
  };

  // Only a checked, answered merge can leave its refresh and cleanup to the next process.
  const needsFinishing = (saved: SavedBatch) => {
    const { batch, checked, mergedAs } = saved;
    const { state } = batch;
    return (
      state._tag === "merged" &&
      !state.unchecked &&
      state.mergedInto !== null &&
      state.mergedInto === batch.checkedAgainst &&
      state.microversionId === mergedAs &&
      saved.finishingAt === mergedAs &&
      (checked !== null || saved.sizeBranch !== undefined) &&
      isOfThisApp(saved)
    );
  };
  /** Since when each batch waits for the click on Merge. */
  const cards = new Map<CadBatchId, number>();
  /** Counts up when there is a card to wait for. */
  const cardNews = yield* SubscriptionRef.make(0);
  const tellOfCard = SubscriptionRef.update(cardNews, (count) => count + 1);
  const noteCard = Effect.fn("CadBatches.noteCard")(function* (saved: SavedBatch) {
    const { batchId, state } = saved.batch;
    if (saved.previewThread !== undefined) return;
    if (state._tag !== "ready-to-merge") cards.delete(batchId);
    else if (!cards.has(batchId)) cards.set(batchId, yield* Clock.currentTimeMillis);
  });
  /** The card for this document that checks still have to wait for, and for how long. */
  const openCard = Effect.fnUntraced(function* (documentId: OnshapeDocumentId) {
    const now = yield* Clock.currentTimeMillis;
    for (const ref of refs.values()) {
      const saved = yield* SubscriptionRef.get(ref);
      if (!saved || saved.batch.plan.source.documentId !== documentId) continue;
      const { batchId, state } = saved.batch;
      if (state._tag !== "ready-to-merge") continue;
      const since = cards.get(batchId);
      const left = since === undefined ? 0 : since + Duration.toMillis(CARD_TIME) - now;
      if (left > 0) return { ref, batchId, left };
    }
    return null;
  });
  /** Until no card for this document holds up the checks any more. */
  const awaitCards = Effect.fnUntraced(function* (documentId: OnshapeDocumentId) {
    while (true) {
      const news = yield* SubscriptionRef.get(cardNews);
      const card = yield* openCard(documentId);
      if (card === null) return;
      const { ref, batchId, left } = card;
      const isOver = SubscriptionRef.changes(ref).pipe(
        Stream.filter(
          (saved) =>
            saved?.batch.batchId !== batchId || saved.batch.state._tag !== "ready-to-merge",
        ),
        Stream.runHead,
      );
      const hasNews = SubscriptionRef.changes(cardNews).pipe(
        Stream.filter((count) => count !== news),
        Stream.runHead,
      );
      yield* Effect.race(isOver, hasNews).pipe(Effect.timeoutOption(left));
    }
  });
  const restoredMerges = new WeakSet<SavedBatch>();
  const open = (threadId: ThreadId) =>
    loading.withLock(
      threadId,
      Effect.gen(function* () {
        const known = refs.get(threadId);
        if (known !== undefined) return known;
        const saved = yield* load(fileOf(threadId));
        if (saved?.previewThread !== undefined) return yield* requestError("storage-failed");
        if (saved !== null) yield* noteNewIds(threadId, saved);
        // Only a verified merge can resume its local refresh and cleanup.
        // An unchecked merge can still be checked, and its shape is looked at until then.
        const isDone =
          saved !== null &&
          ["merged", "merged-broken", "discarded"].includes(saved.batch.state._tag);
        if (isDone) yield* dropModel({ threadId, saved });
        const initial = isDone ? withoutModel(saved) : saved;
        if (initial && needsFinishing(initial)) restoredMerges.add(initial);
        const ref: Ref = yield* SubscriptionRef.make(initial);
        if (initial) yield* noteCard(initial);
        refs.set(threadId, ref);
        if (initial?.batch.state._tag === "ready-to-merge") yield* tellOfCard;
        return ref;
      }),
    );

  // Only the click that owns this drawing can hand it to a verified receipt.
  const heldDrawings = new Map<string, NonNullable<ReturnType<typeof placedSends.holdDrawing>>>();
  const takeDrawing = (yesId: string) => {
    const held = heldDrawings.get(yesId);
    heldDrawings.delete(yesId);
    return held;
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const held of heldDrawings.values()) held.release();
    }),
  );

  /** By `yesId`, what the user has taken back. The work that is running still has it in what it saves. */
  const takenBack = new Set<string>();
  const isTakenBack = ({ agreed }: SavedBatch) =>
    agreed !== undefined && takenBack.has(agreed.yesId);
  const asAgreed = (saved: SavedBatch) => (isTakenBack(saved) ? withoutYes(saved) : saved);
  /** At once, without a save: after a crash there is no yes in any case. */
  const takeBackYes = (ref: Ref) =>
    SubscriptionRef.update(ref, (saved) => {
      if (saved?.agreed === undefined) return saved;
      takenBack.add(saved.agreed.yesId);
      takeDrawing(saved.agreed.yesId)?.release();
      return withoutYes(saved);
    });

  // The running job has its own snapshot. Carry a concurrent click forward only
  // while this exact agreement is still proceeding without user intervention.
  // Only the original merge can consume a second click. A later manual Check cannot.
  const takingNext = new Set<CadBatchId>();
  const acceptsNext = ({ agreed, batch: { state, batchId } }: SavedBatch) =>
    agreed !== undefined &&
    (["applying", "checking", "ready-to-merge", "merging"].includes(state._tag) ||
      ((state._tag === "merged" || state._tag === "merged-unverified") &&
        !state.unchecked &&
        takingNext.has(batchId)));
  const publish = (ref: Ref, { queued: _, ...next }: SavedBatch) =>
    Effect.andThen(
      noteCard(next),
      SubscriptionRef.update(ref, (before) => {
        const saved = asAgreed(next);
        const state = saved.batch.state;
        if (
          before?.agreed &&
          (before.agreed.yesId !== saved.agreed?.yesId ||
            state._tag === "interrupted" ||
            state._tag === "merged" ||
            state._tag === "merged-broken" ||
            (state._tag === "merged-unverified" && state.unchecked))
        )
          takeDrawing(before.agreed.yesId)?.release();
        return before?.queued && acceptsNext(saved) && before.agreed?.yesId === saved.agreed?.yesId
          ? { ...saved, queued: before.queued }
          : saved;
      }),
    ).pipe(
      Effect.andThen(
        next.previewThread === undefined && next.batch.state._tag === "ready-to-merge"
          ? tellOfCard
          : Effect.void,
      ),
    );

  const drawingAt = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { source, draftRevision, variableChanges, operations }: CadBatch["plan"],
  ) {
    const current = yield* rebuilds.current({ threadId });
    const local = current?.result;
    const sizeOnly = !!variableChanges?.length && !operations.length;
    const picture =
      sizeOnly &&
      current?.picture?.draftRevision === draftRevision &&
      sameJson(current.picture.source, source)
        ? current.picture
        : undefined;
    const localModelId =
      picture?.partModelId ??
      (current?.rebuilding === null &&
      local?.draftRevision === draftRevision &&
      !CadLocalRebuilds.isIncompleteDrawing(local) &&
      !(sizeOnly && local.stop && !local.partly?.level)
        ? (local.partly?.modelId ?? local.modelId)
        : null);
    const partly = picture?.partly ?? local?.partly;
    return {
      input: { threadId, tab: source, draftRevision, localModelId, ...(picture && { picture }) },
      isBlocked: () => !!partly && rebuilds.isBlocked(partly),
      // Failures already present on the synced part do not describe the
      // new dimensions. A new local failure always requires the full check.
      canCheckLater: (statuses: SavedBatch["statuses"]) =>
        !!localModelId &&
        ![
          ...(local?.draftRevision === draftRevision ? local.features : []),
          ...(partly?.features ?? []),
        ].some(
          (feature) => feature.status === "ERROR" && statuses[feature.featureId] !== "ERROR",
        ) &&
        !(local?.draftRevision === draftRevision && local.stop?.reason === "failed") &&
        (partly
          ? !!partly.level && !partly.leftOut.length
          : !!local?.modelId && !local.stop && local.draftRevision === draftRevision),
      advanced: (current?.rebuilding ?? local?.draftRevision ?? -1) > draftRevision,
    };
  });

  const holdDrawing = Effect.fnUntraced(function* (threadId: ThreadId, saved: SavedBatch) {
    const {
      agreed,
      batch: { plan, state },
    } = saved;
    if (
      !agreed ||
      isTakenBack(saved) ||
      heldDrawings.has(agreed.yesId) ||
      state._tag === "merging" ||
      plan.placed ||
      plan.otherParts?.length
    )
      return;
    const { input, isBlocked } = yield* drawingAt(threadId, plan);
    if (isTakenBack(saved)) return;
    const held = placedSends.holdDrawing({ ...input, isBlocked });
    if (held) heldDrawings.set(agreed.yesId, held);
  });

  // A checked part mesh can arrive before its assembly positions. Keep the
  // local drawing until the exact robot has been put together.
  const keepSentDrawing = Effect.fnUntraced(function* (threadId: ThreadId, saved: SavedBatch) {
    const { plan, checkedAgainst } = saved.batch;
    if (
      (saved.sizeBranch || saved.checked?.isUnseen || saved.checked?.modelId) &&
      !plan.placed &&
      !plan.otherParts?.length &&
      needsFinishing(saved) &&
      checkedAgainst === plan.source.microversionId
    ) {
      const { input, advanced, isBlocked } = yield* drawingAt(threadId, plan);
      if (isTakenBack(saved)) return;
      // A busy assembly may save after publication. Transfer the pin to that
      // save, unless the rebuild of the same edit withdrew its approval.
      const clicked =
        (saved.agreed && takeDrawing(saved.agreed.yesId)) ??
        (input.picture ? placedSends.holdDrawing({ ...input, isBlocked }) : null);
      const held =
        clicked &&
        (advanced ||
          clicked.draft.drawing.exact ||
          clicked.draft.drawing.partModelId === input.localModelId)
          ? clicked
          : undefined;
      if (!held) clicked?.release();
      yield* placedSends.keepSentDrawing({
        ...input,
        ...(held && { held }),
        preview: saved.sizeBranch ?? saved.checked!.microversionId,
        ...(saved.checked?.modelId && { checkedModelId: saved.checked.modelId }),
      });
    }
  });

  /** Clients never see a state that a crash could undo. */
  const save = (file: string, ref: Ref, wanted: SavedBatch, beforePublish: Effect.Effect<void>) => {
    const { queued: _, ...saved } = asAgreed(wanted);
    return encodeSaved(saved).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      // It holds them all now. Any that stay behind are no longer the next ones.
      Effect.andThen(Effect.ignore(fs.remove(recordsOf(file), { force: true }))),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(storageFailed),
      Effect.andThen(beforePublish),
      // Retire a warning only after its checked inverse is durable, before
      // clients can see a successful Take back with the old button still enabled.
      Effect.andThen(
        saved.undoSizeSend && saved.batch.state._tag === "merged" && !saved.batch.state.unchecked
          ? sizes.remove(saved.undoSizeSend).pipe(logOnly("Could not retire a CAD size warning"))
          : Effect.void,
      ),
      Effect.andThen(publish(ref, saved)),
      Effect.uninterruptible,
      Effect.as(saved),
    );
  };

  /** One thread's saved batch, and the calls it may make. */
  const jobFor = (
    threadId: ThreadId,
    ref: Ref,
    first: SavedBatch,
    file = fileOf(threadId),
    obsolete?: Deferred.Deferred<void>,
  ) => {
    const onshape = BatchOnshape.make({
      bridge,
      source: first.batch.plan.source,
      accountId: first.accountId,
    });
    let current = first;
    let shownAt = Number.NEGATIVE_INFINITY;
    /** Lets clients know now and then. Needs no save, because a crash undoes only what they saw of it. */
    const show = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - shownAt < PROGRESS_EVERY_MS) return;
      shownAt = now;
      yield* publish(ref, current);
    });
    const set = (next: SavedBatch) =>
      save(
        file,
        ref,
        next,
        next.finishingAt && !current.finishingAt ? keepSentDrawing(threadId, next) : Effect.void,
      ).pipe(Effect.tap(() => Effect.sync(() => (current = next))));
    /**
     * For whoever has proof that main holds this batch: Onshape's own answer to the merge, or features in main
     * that it made. Said at once, because nothing after that is sure to happen. A state is no proof.
     */
    const noteInMain = Effect.suspend(() => {
      if (first.previewThread !== undefined) return Effect.void;
      const { draftRevision, source } = current.batch.plan;
      return mirror.noteMerge({ threadId, draftRevision, source });
    });
    return {
      threadId,
      ref,
      file,
      obsolete,
      onshape,
      mainId: first.batch.plan.source.workspaceId,
      get saved() {
        return current;
      },
      set,
      noteInMain,
      setState: (state: CadBatchState) => set(withState(current, state)),
      /** For what a later save can bring along, because a crash before that may lose it. */
      remember: (next: SavedBatch) => void (current = next),
      progress: (appliedOperations: number) =>
        Effect.suspend(() => {
          current = withState(current, { _tag: "applying", appliedOperations });
          return show;
        }),
      /** Saves what Onshape answered to a step, before the next one is sent. */
      record: Effect.fnUntraced(
        function* (
          index: number,
          version: OnshapeMicroversionId | null,
          result: StepRecord["result"],
          tab?: OnshapeElementId,
        ) {
          const { batchId, branchWorkspaceId } = current.batch;
          if (branchWorkspaceId === null) return;
          const record = {
            batchId,
            branchId: branchWorkspaceId,
            index,
            version,
            result,
            ...(tab && { tab }),
          };
          // On a line of its own, whatever an earlier crash left behind. Not synced to the disk: after
          // a power cut the step counts as unanswered.
          const line = `\n${yield* encodeRecord(record)}`;
          yield* fs.writeFileString(recordsOf(file), line, { flag: "a", mode: 0o600 });
          current = withRecord(current, record);
        },
        Effect.catch(storageFailed),
        Effect.uninterruptible,
      ),
    };
  };
  type Job = ReturnType<typeof jobFor> & { readonly otherPart?: string | undefined };

  // Only the selected tab's operation indexes can be used in the panel.
  const problemsIn = (job: Job, problems: readonly CadFeatureProblem[]) =>
    job.otherPart === undefined
      ? problems
      : problems.map((problem) => ({
          ...problem,
          name: job.otherPart + " / " + problem.name,
          operationIndex: null,
        }));

  /** A view of the one durable job. A tab has no independent branch, save file or merge. */
  const otherJobs = (job: Job): Job[] =>
    (job.saved.siblings ?? []).map(({ plan }, index) => ({
      ...job,
      otherPart: job.saved.batch.plan.otherParts?.find(
        ({ source }) => source.elementId === plan.source.elementId,
      )?.name,
      onshape: BatchOnshape.make({ bridge, source: plan.source, accountId: job.saved.accountId }),
      get saved() {
        return atTab(job.saved, index);
      },
      set: (next) => job.set(atTab(next, index)),
      remember: (next) => job.remember(atTab(next, index)),
      record: (step, version, result) => job.record(step, version, result, plan.source.elementId),
    }));

  /** Every feature that is not fine. When the batch broke any, also why, as far as Onshape says. */
  const findProblems = Effect.fn("CadBatches.findProblems")(function* (
    job: Job,
    workspaceId: OnshapeWorkspaceId,
    now: BatchOnshape.BranchFeatures,
    stillLost: ReturnType<typeof lostIn> = [],
  ) {
    const { batch, statuses } = job.saved;
    const operationIndexes = new Map(
      batch.plan.operations.map((operation, index) => {
        const id =
          operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId;
        return [batch.featureIds[id] ?? id, index];
      }),
    );

    const problems = now.features.flatMap((feature): Array<CadFeatureProblem> => {
      const { featureId, featureType } = feature;
      const name = shownName(feature);
      const status = now.statuses[featureId] ?? "UNKNOWN";
      const operationIndex = operationIndexes.get(featureId) ?? null;
      const lost = stillLost.find((one) => one.featureId === featureId);
      const before = statuses[featureId];
      // Onshape's own reason says more, unless it is an old one.
      if (lost !== undefined && (!isBroken(status) || before === "ERROR")) {
        return [lostPickProblem(feature, operationIndex, lost.parameterId)];
      }
      if (status === "OK" || status === "INFO") return [];
      return [
        {
          featureId,
          name,
          featureType,
          status,
          reason: null,
          parameterId: null,
          operationIndex,
          brokenBefore: before === "ERROR" || (before === "WARNING" && status === "WARNING"),
        },
      ];
    });
    const notApplied = notAppliedIn(job.saved);
    const refused = new Set(notApplied.map(({ featureId }) => featureId));
    // Why the change was refused matters more than what the feature still has from before.
    const others = problems.filter(({ featureId }) => !refused.has(featureId));
    const all = withFirstCauses(job.saved, now.features, [...notApplied, ...others], refused);
    if (!all.some(blocks)) return { problems: all, isBlocked: false };
    // Why the rest failed is known then.
    const unexplained = all.filter(
      ({ featureId, status, reason, causedBy }) =>
        isBroken(status) &&
        reason === null &&
        (causedBy ?? null) === null &&
        !refused.has(featureId),
    );
    if (unexplained.length === 0) return { problems: all, isBlocked: false };
    // The verdict stands without the reasons, so a refusal here only leaves them out.
    return yield* job.onshape.failureReasons(workspaceId, idsOf(unexplained)).pipe(
      Effect.map((reasons) => ({
        problems: all.map((problem) =>
          problem.reason === null ? { ...problem, ...reasons.get(problem.featureId) } : problem,
        ),
        isBlocked: false,
      })),
      Effect.catch((error) =>
        Effect.succeed({
          problems: all,
          // Running out of reasons is normal. Anything else means stop until the user acts.
          isBlocked: error._tag === "OnshapeBlockedError" && error.reason === "blocked",
        }),
      ),
    );
  });

  /**
   * Takes over every branch with this attempt's own name. Its creation may have landed without us
   * hearing of it, or twice, because a browser sends a request again when its connection closes. Later
   * ones with that name are someone else's, so this is asked only while `creatingBranch` is set. One
   * that is not surely as it was made is set aside, and only the user can have it deleted.
   */
  const adoptBranches = Effect.fn("CadBatches.adoptBranches")(function* (job: Job) {
    const { batch, retiredBranches } = job.saved;
    // A discard that was cut off frees a number, so a name can be one of an older branch.
    const known = new Set(retiredBranches.map(({ workspaceId }) => workspaceId));
    const all = yield* job.onshape.findBranches(branchName(job.saved));
    const named = all.filter((one) => !known.has(one.id));
    const asMade = batch.plan.source.microversionId;
    const current = named.find((one) => one.microversion === asMade);
    const id = batch.branchWorkspaceId ?? current?.id ?? null;
    // A new branch has the microversion of the main it was made from. So does its twin, unless someone
    // has worked on it since.
    const checkedAgainst =
      batch.branchWorkspaceId === null ? (current?.microversion ?? null) : batch.checkedAgainst;
    // The workspace list confirms the new branch still points at the synced document.
    // Its complete table was already read between two matching version reads at Sync.
    const { tables } = job.saved;
    const useSyncedTable =
      job.saved.previewThread &&
      !job.saved.siblings?.length &&
      !batch.plan.operations.length &&
      !batch.plan.partLooks?.length &&
      tables?.base.length === 1 &&
      checkedAgainst === asMade &&
      named.some((one) => one.id === id && one.microversion === asMade) &&
      tables.base.every(hasAllExpressions);
    yield* job.set({
      ...job.saved,
      ...(useSyncedTable && { tables: { ...tables, start: tables.base } }),
      creatingBranch: false,
      batch: { ...batch, branchWorkspaceId: id, checkedAgainst },
      retiredBranches: [
        ...retiredBranches,
        ...named
          .filter((one) => one.id !== id)
          .map((twin) => ({
            workspaceId: twin.id,
            microversionId: checkedAgainst ?? asMade,
            // Nothing was written there, so it is as it was made or not the same any more.
            isProven: true,
          })),
      ],
    });
    return id;
  });

  const ensureBranch = Effect.fn("CadBatches.ensureBranch")(function* (job: Job) {
    // Looking for branches is no attempt to make one. Only the attempt says whether this account may.
    const adopted = job.saved.creatingBranch
      ? yield* adoptBranches(job).pipe(rejected("check"))
      : job.saved.batch.branchWorkspaceId;
    if (adopted !== null) return adopted;

    yield* job.set({ ...job.saved, creatingBranch: true });
    const notCreated = () => job.set({ ...job.saved, creatingBranch: false });
    // Even the last local save can outlast the scheduled edit. No POST
    // means cleanup needn't look for a branch with a lost reply.
    if (job.obsolete && (yield* obsoletePreview(job, "scheduled"))) {
      yield* notCreated();
      return null;
    }
    const branch = yield* job.onshape.createBranch(branchName(job.saved)).pipe(
      Effect.tapError((error) => (mayHaveLanded(error) ? Effect.void : notCreated())),
      rejected("create-branch"),
    );
    if (
      branch.id === job.mainId ||
      (job.saved.previewThread && branch.name !== branchName(job.saved))
    ) {
      yield* notCreated();
      return yield* stopped("unexpected-result");
    }
    yield* job.set({
      ...job.saved,
      batch: {
        ...job.saved.batch,
        branchWorkspaceId: branch.id,
        checkedAgainst: branch.microversion,
      },
    });
    yield* adoptBranches(job).pipe(rejected("check"));
    return branch.id;
  });

  /**
   * Stops unless the branch holds the steps so far and nothing else. What Onshape stored is judged by
   * its answers, and any other difference from those is someone else's edit. A feature in `lost` is
   * reported as a problem instead.
   */
  const verifyBranch = Effect.fn("CadBatches.verifyBranch")(function* (
    job: Job,
    start: Features,
    now: BatchOnshape.BranchFeatures,
    lost: ReturnType<typeof lostIn>,
    /**
     * The history has shown that every write since the start of the branch is ours. Then a feature that this did not
     * write to can still differ, because Onshape changes some by itself: one that refers to another tab of the
     * document names that tab's version, and a new value in a Variable Studio gives every tab a new one.
     */
    isAllOurs: boolean,
  ) {
    const { batch, workingFeatures: working, answers = {} } = job.saved;
    const { featureIds } = batch;
    const steps = appliedSteps(job.saved, start);
    const count = steps.length;
    const known = new Set(lost.map(({ featureId }) => featureId));
    const unstored = findUnstored({ steps, count, featureIds, answers, lost: known });
    if (unstored !== null) return yield* stopped("unexpected-result", unstored);
    const actual = now.features;
    const list = { start, working, steps, count, featureIds, answers, actual };
    const changed = findMismatch({ ...list, onlyWritten: isAllOurs });
    if (changed === null) return;
    // The missing ids may be all that is wrong, and only another read can tell.
    if (lacksIds(actual)) return yield* stopped("picks-unreadable");
    return yield* stopped("branch-changed", changed);
  });

  /**
   * Stops when somebody worked in another tab of the branch between two of our writes, or merged into it.
   * No version shows that, because the next answer names one that has it all. The tabs we wrote to are
   * compared in full. Gives how far that is known, null when the answer does not tell.
   */
  const verifyHistory = Effect.fn("CadBatches.verifyHistory")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { batch, historyRead, ownVersions: own = [] } = job.saved;
    const since = historyRead?.version ?? batch.checkedAgainst;
    // An unnamed write of ours would look like somebody else's.
    if (since === null || own.length === 0 || own.includes(null)) return null;
    // One that never has our last write proves nothing, and the branch is judged without it.
    const history = yield* askAgain(
      job.onshape.history(branchId).pipe(rejected("check")),
      ([last]) => isBeforeOurs(job.saved, last.microversionId),
    );
    const isNothingNew = history[0].microversionId === since;
    const first = isNothingNew ? -1 : history.findIndex(({ before }) => before === since);
    const reachesBack = isNothingNew || first !== -1;
    const isUpToDate = history.some(({ microversionId }) => microversionId === own.at(-1));
    // There is more than Onshape shows, so nobody can tell any more who did it.
    if (!reachesBack && isUpToDate && history.length >= BatchOnshape.HISTORY_LENGTH)
      return yield* stopped("branch-changed");
    // Any other answer that does not go back that far proves nothing.
    const entries = history.slice(0, first + 1);
    const isOwn = ({ microversionId }: (typeof entries)[number]) => own.includes(microversionId);
    const ownTabs = new Set(entries.filter(isOwn).flatMap(({ tab }) => tab ?? []));
    const isForeign = (entry: (typeof entries)[number]) =>
      !isOwn(entry) && (entry.tab === null || !ownTabs.has(entry.tab));
    if (entries.some(isForeign)) return yield* stopped("branch-changed");
    return reachesBack && isUpToDate
      ? {
          version: history[0].microversionId,
          writes: own.length,
          isExact:
            isChain(entries, since) &&
            sameJson(
              entries.map(({ microversionId }) => microversionId).toReversed(),
              own.slice(historyRead?.writes ?? 0),
            ),
        }
      : null;
  });

  /** What the history says before the features are compared, and whether it proves that this list is only ours. */
  const askHistory = Effect.fn("CadBatches.askHistory")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    now: BatchOnshape.BranchFeatures,
  ) {
    const { historyRead, foreign } = yield* verifyHistory(job, branchId).pipe(
      Effect.map((historyRead) => ({ historyRead, foreign: null })),
      // Said only after the features, because they tell more about what somebody has changed.
      Effect.catchIf(isForeignWork, (foreign) => Effect.succeed({ historyRead: null, foreign })),
    );
    const isAllOurs =
      historyRead?.isExact === true &&
      isAllProven(looked(job.saved, historyRead)) &&
      now.microversionId === job.saved.versionAfter;
    return { foreign, historyRead, isAllOurs };
  });

  /** Asked right before every write of a check, because the draft can change or the user can click during the last call. */
  const mustStop = (job: Job) =>
    job.obsolete ? Deferred.isDone(job.obsolete) : Effect.succeed(false);

  const sendSteps = Effect.fn("CadBatches.sendSteps")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    start: Features,
    earlierOperations = 0,
  ) {
    const { steps } = stepsOf(job.saved, start);
    const working = job.saved.workingFeatures;
    /** Not zero when an earlier attempt was cut off, and nothing has happened on the branch since. */
    const first = job.saved.landedSteps;
    const applied = appliedSteps(job.saved, start);
    const { length: count } = applied;
    /** The branch's order by the draft's own ids, and where the bar is in it. */
    let order = orderAfter({ start, working, steps: applied, count, featureIds: {} });
    let bar = order.length;
    const moveBar = Effect.fnUntraced(function* (to: number) {
      if (!job.saved.movedRollbackBar) {
        yield* job.set({ ...job.saved, movedRollbackBar: true });
        // The caller ends as well.
        if (yield* mustStop(job)) return null;
      }
      const { left, version } = yield* job.onshape.moveRollbackBar(branchId, to);
      yield* job.record(job.saved.landedSteps, version, { _tag: "bar-moved" });
      bar = to;
      return left;
    });
    // An earlier attempt may have left it anywhere.
    // Only the answer to a move tells how many Onshape still allows, and not always.
    let hasMoved = job.saved.movedRollbackBar;
    let left = hasMoved ? yield* moveBar(bar).pipe(rejected("check")) : null;
    let isCounted = false;
    /** The moves for the steps that are left. Null at first, and again when a step was left out. */
    let plan: ReadonlyMap<BatchStep, ReturnType<typeof planBar>[number]> | null = null;
    /** New features that are not there. What needs one of them is left out as well. */
    const missing = (job.saved.notApplied ?? []).flatMap(({ index }) => {
      const step = steps[index];
      return step?._tag === "add" ? [step.feature] : [];
    });

    const featureIn = (step: BatchStep) =>
      step._tag === "add" ? step.feature : step._tag === "update" ? step.to : undefined;
    const planFrom = (index: number) => {
      const absent = [...missing];
      const rest = steps.slice(index).filter((step) => {
        const feature = featureIn(step);
        const isLeftOut = feature && findNeeded(feature, absent, working) !== undefined;
        if (isLeftOut && step._tag === "add") absent.push(step.feature);
        return !isLeftOut;
      });
      const moves = planBar({
        order,
        bar,
        working,
        steps: rest,
        movesFirst: !hasMoved && !isCounted,
      });
      return new Map(rest.map((step, at) => [step, moves[at]!]));
    };

    /** Onshape's answer, or null once the step is on record as one that is not on the branch. */
    const unlessRefused = <A>(
      index: number,
      step: BatchStep,
      write: Effect.Effect<A, OnshapeError | BatchOnshape.OnshapeRejected>,
    ) =>
      write.pipe(
        Effect.catchIf(
          (error): error is BatchOnshape.OnshapeRejected =>
            BatchOnshape.isRejected(error) && REFUSES_THE_CHANGE.has(error.status),
          ({ message }) => leaveOut(index, step, message).pipe(Effect.as(null)),
        ),
        rejected("operation", job.otherPart === undefined ? step.operationIndex : null),
      );
    const leaveOut = Effect.fnUntraced(function* (
      index: number,
      step: BatchStep,
      reason: string | null,
    ) {
      yield* job.record(index, null, { _tag: "not-applied", reason });
      if (step._tag === "add") missing.push(step.feature);
      plan = null;
      if (index === steps.length - 1 && bar !== order.length && !(yield* mustStop(job)))
        yield* moveBar(order.length);
    });

    for (const [index, step] of steps.entries()) {
      if (index < first) continue;
      if (yield* mustStop(job)) return;
      const { ownVersions = [], historyRead } = job.saved;
      // Later the history would no longer reach back to the last look. Without an answer it asks before each write.
      if (ownVersions.length - (historyRead?.writes ?? 0) >= WRITES_PER_LOOK) {
        const read = yield* verifyHistory(job, branchId);
        if (read !== null) yield* job.set(looked(job.saved, read));
        if (yield* mustStop(job)) return;
      }
      const { featureIds } = job.saved.batch;
      yield* job.progress(earlierOperations + step.operationIndex);
      const sent = rejected("operation", job.otherPart === undefined ? step.operationIndex : null);
      const feature = featureIn(step);
      const needed = feature && findNeeded(feature, missing, working);
      if (needed !== undefined) {
        const reason = `Not sent, because it needs "${shownName(needed)}".`;
        yield* leaveOut(index, step, reason).pipe(sent);
        continue;
      }

      plan ??= planFrom(index);
      const { before: stop, after } = plan.get(step)!;
      let stopsAt = stop;
      // Before the first write is the time to find out that the moves do not suffice. So the bar is moved
      // even to where it already is, but only once in a run.
      const total = countMoves([...plan.values()]);
      if (!isCounted && total > 0) {
        let movesToCome = total;
        if (!hasMoved || (left === null && stop !== null)) {
          left = yield* moveBar(stop ?? bar).pipe(sent);
          hasMoved = true;
          if (stop !== null) movesToCome -= 1;
          stopsAt = null;
        }
        if (left !== null && left < movesToCome) {
          // As many as trying again takes, which first puts the bar back to the end.
          const barMoves = { needed: total + 1, left };
          const failure = { _tag: "stopped", reason: "too-few-bar-moves", barMoves } as const;
          return yield* new BatchStopped({ failure });
        }
      }
      isCounted = true;
      if (yield* mustStop(job)) return;
      if (stopsAt !== null) {
        yield* moveBar(stopsAt).pipe(sent);
        if (yield* mustStop(job)) return;
      }

      if (step._tag === "add") {
        const placeholder = step.feature.featureId;
        const added = yield* unlessRefused(
          index,
          step,
          job.onshape.addFeature(branchId, toSend(step.feature, featureIds)),
        );
        if (added === null) continue;
        const { answer, version } = added;
        yield* job.record(index, version, { _tag: "added", placeholder, answer });
        order = order.toSpliced(bar, 0, placeholder);
        bar += 1;
      } else if (step._tag === "update") {
        const updated = yield* unlessRefused(
          index,
          step,
          (changesOnlyParameters(step.from, step.to)
            ? job.onshape.updateParameters
            : job.onshape.replaceFeature)(branchId, toSend(step.to, featureIds)),
        );
        if (updated === null) continue;
        const { answer, version } = updated;
        yield* job.record(index, version, { _tag: "updated", answer });
      } else {
        const deleted = yield* unlessRefused(
          index,
          step,
          job.onshape.deleteFeature(branchId, step.featureId).pipe(
            // Gone already, as when the request was sent twice. The check looks at the branch.
            Effect.catchIf(
              (error) => BatchOnshape.isRejected(error) && error.status === 404,
              () => Effect.succeed({ version: null }),
            ),
          ),
        );
        if (deleted === null) continue;
        yield* job.record(index, deleted.version, { _tag: "deleted" });
        order = order.filter((id) => id !== step.featureId);
        bar = order.length;
      }
      if (after !== null) {
        if (yield* mustStop(job)) return;
        yield* moveBar(after).pipe(sent);
      }
    }
  });

  /**
   * Lets the user see what Onshape rebuilt before they merge. Worth having, not worth failing for: the
   * check has passed, and the panel says when there is no model. Gives the model, null without one, and
   * the ids of all parts that Onshape lists. `listed` are its parts when they were asked for already, null when
   * Onshape did not say.
   */
  const saveShape = (
    job: Job,
    workspaceId: OnshapeWorkspaceId,
    microversionId: OnshapeMicroversionId,
    features: Features,
    listed?: Effect.Effect<PartsList | null>,
    comparisonOnly = false,
    quick = false,
  ) => {
    const { batch, accountId, places } = job.saved;
    const { documentId, elementId } = batch.plan.source;
    const reads = PartStudioReads.make(bridge, { documentId, elementId, workspaceId }, accountId);
    const parts = listed?.pipe(
      Effect.filterOrFail(
        (list) => list !== null,
        () => new OnshapeUnavailableError({ maybeSent: true }),
      ),
    );
    return Effect.gen(function* () {
      const [spent, { shape, identities }] = yield* reads
        .geometry(microversionId, parts, quick || job.saved.previewThread !== undefined)
        .pipe(Effect.timeout(SHAPE_TIMEOUT), Effect.timed);
      // An earlier branch's shape may still be there if dropping it failed.
      if (shape === null) {
        if (!comparisonOnly)
          yield* models.dropBatch({ threadId: job.threadId, batchId: batch.batchId });
        return null;
      }
      // Last, because a refusal can stop every later read. Onshape allows few of these calls, and
      // without an answer the panel says it could not check. The wait takes no time from the shape.
      // What made each face also tells which part a placed one is.
      const isPlacing = places?.parts.some(({ part }) => part._tag === "draft") ?? false;
      const isNaming = batch.plan.partLooks !== undefined;
      const asked = isPlacing || isNaming ? features : addedHoles(batch);
      const faceMakers =
        asked.length === 0
          ? null
          : yield* reads.faceMakers(microversionId, asked).pipe(
              Effect.timeoutOrElse({
                duration: FACE_MAKERS_TIMEOUT,
                orElse: () => Effect.succeed(null),
              }),
            );
      yield* waitForBase(job.threadId, batch.batchId);
      const model = yield* models
        .save({
          threadId: job.threadId,
          source: { _tag: "batch", batchId: batch.batchId },
          ...(job.saved.previewThread && { preview: true as const }),
          ...(comparisonOnly && { comparisonOnly: true as const }),
          microversionId,
          ...shape,
          faceFeatureIds: faceMakers?.faceFeatureIds ?? new Map(),
        })
        .pipe(Effect.timeout(Duration.subtract(SHAPE_TIMEOUT, spent)));
      return model && { modelId: model.modelId, partIds: [...shape.solidParts.keys()], identities };
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Could not show what Onshape rebuilt for a CAD batch", cause).pipe(
            Effect.as(null),
          ),
      ),
      // Only interruption is left, but its type still names the errors handled above.
      Effect.orDie,
    );
  };

  /** Which parts the Part Studio has at a version, null when Onshape does not say. */
  const readParts = (
    { saved: { batch, accountId } }: Job,
    microversionId: OnshapeMicroversionId,
    timeout: Duration.Input,
  ): Effect.Effect<PartsList | null> =>
    listParts({
      bridge,
      accountId,
      source: {
        ...batch.plan.source,
        microversionId,
        versionId: null,
        configuration: "default",
      },
    }).pipe(
      Effect.timeout(timeout),
      Effect.catch((error) =>
        Effect.logWarning("Onshape did not list the parts of a version.", { error }).pipe(
          Effect.as(null),
        ),
      ),
    );

  /** Which drawing here shows the draft that this sends. Null once the draft has moved on, or without any. */
  const drawnFor = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { draftRevision }: CadBatch["plan"],
  ) {
    const { result } = yield* rebuilds.current({ threadId });
    return result?.draftRevision === draftRevision ? drawnDraft(result) : null;
  });

  const lookForOtherParts = Effect.fn("CadBatches.lookForOtherParts")(function* (
    threadId: ThreadId,
    drawn: DrawnDraft | null,
    lists: Record<"inMain" | "onBranch", PartsList["identities"]>,
  ): Effect.fn.Return<CadOtherPartsGone | undefined> {
    const { inMain, onBranch } = lists;
    const shown = drawn && (yield* rebuilds.partsOfDrawing(threadId, drawn.modelId));
    if (!drawn || !shown || !inMain || !onBranch) return { names: [], uncheckedCount: null };
    // The drawing has no curves.
    const bodiesOf = (parts: NonNullable<PartsList["identities"]>) =>
      new Set([...parts.values()].flatMap((p) => (p.bodyType === "wire" ? [] : [p.partId])));
    return partsGone(drawn, shown, { inMain: bodiesOf(inMain), onBranch: bodiesOf(onBranch) });
  });
  /**
   * The same without a deletion. Null when nobody can tell, which is no reason to ask: Onshape did not list the parts,
   * or the user took out a feature and no drawing here shows what goes with it.
   */
  const lookForFewerParts = Effect.fn("CadBatches.lookForFewerParts")(function* (
    threadId: ThreadId,
    plan: CadBatch["plan"],
    draft: DrawnDraft | null,
    { inMain, onBranch }: Record<"inMain" | "onBranch", PartsList["identities"]>,
  ): Effect.fn.Return<CadOtherPartsGone | null | undefined> {
    if (!inMain || !onBranch) return null;
    const shown = draft && (yield* rebuilds.partsOfDrawing(threadId, draft.modelId));
    const fewer = fewerParts({ inMain, onBranch }, draft && shown ? { draft, shown } : null);
    return fewer && !shown && takesOutFeatures(plan) ? null : fewer;
  });

  /** The user's deletions that did not work in Onshape, as far as that is certain. */
  const lookForPartsLeft = Effect.fn("CadBatches.lookForPartsLeft")(
    function* ({ threadId, saved }: Job, onBranch: PartsList["identities"]) {
      const { plan, checkedAgainst, featureIds } = saved.batch;
      // At another version of main the same place can be another part's.
      if (!onBranch || !deletesParts(plan) || checkedAgainst !== plan.source.microversionId)
        return [];
      const synced = yield* rebuilds.drawingFile(threadId, plan.source);
      const left = synced
        ? yield* Effect.try({
            try: () => partsLeft(synced, saved, onBranch),
            catch: () => "unreadable" as const,
          })
        : [];
      return left.map(({ featureId, name, featureType }): CadFeatureProblem => ({
        featureId: featureIds[featureId] ?? featureId,
        name,
        featureType,
        status: "WARNING",
        reason: "The part is still there in Onshape.",
        parameterId: null,
        operationIndex: plan.operations.findIndex(
          (op) => op._tag === "add-feature" && op.feature.featureId === featureId,
        ),
        brokenBefore: false,
      }));
    },
    // A shape that cannot be read proves nothing.
    Effect.orElseSucceed(() => []),
  );

  /**
   * What `compareShape` is going to say whatever Onshape has built, null when that depends on it. Null as well when
   * parts are placed or named, which needs the shape for more than the comparison.
   */
  const whyIncomparable = ({ threadId, saved: { batch } }: Job) => {
    const { source, operations, variableChanges = [], partLooks = [], placed } = batch.plan;
    const isOnlyThePart =
      operations.length + variableChanges.length > 0 &&
      partLooks.length === 0 &&
      placed === undefined;
    // On a newer main the comparison has more to say, and the user is asked anyway.
    return isOnlyThePart && batch.checkedAgainst === source.microversionId
      ? rebuilds.whyNotCompared({ threadId, base: source })
      : Effect.succeed(null);
  };

  /**
   * Whether Onshape built what the user saw here before they sent it. It takes nothing more from Onshape,
   * and stands in nobody's way: without an answer, the user is told that nobody compared them. Undefined when
   * the send changes nothing in the Part Studio, which then has no preview either.
   */
  const compareShape = Effect.fn("CadBatches.compareShape")(function* (
    { threadId, saved }: Job,
    onshape: Effect.Success<ReturnType<typeof saveShape>>,
  ): Effect.fn.Return<CadShapeCheck | undefined> {
    const { batch, baseFeatures, workingFeatures, start } = saved;
    const { source, operations, variableChanges = [] } = batch.plan;
    if (operations.length + variableChanges.length === 0) return undefined;
    if (onshape === null) return { _tag: "not-compared", reason: "no-shape" };
    // The inverse is constructed from Main, not from the displayed local
    // draft. Comparing its shape to that draft would report a false mismatch.
    if (saved.undoSizeSend) return { _tag: "not-compared", reason: "not-built-here" };
    const isOnNewerMain = batch.checkedAgainst !== source.microversionId;
    // A pick that has only ids says nothing else, so those have to be the very same.
    if (isOnNewerMain && !isAsAnswered(baseFeatures, start ?? undefined))
      return { _tag: "not-compared", reason: "newer-main" };
    const check = yield* rebuilds.compareSent({
      threadId,
      base: source,
      draft: { revision: batch.plan.draftRevision, workingFeatures, operations, variableChanges },
      isOnNewerMain,
      onshape,
    });
    if (check._tag !== "differs") return check;
    // This computer knows new features by the draft's own ids.
    const places = check.places.map((place) => ({
      ...place,
      featureIds: [...new Set(place.featureIds.map((id) => batch.featureIds[id] ?? id))],
    }));
    return { ...check, places };
  });

  // The next click can start all its reads. Only publishing its model and
  // comparing against the base need the previous drawing to be adopted first.
  const adopting = new Map<ThreadId, { batchId: CadBatchId; done: Deferred.Deferred<void> }>();
  const adoptingBase = (threadId: ThreadId, batchId: CadBatchId) => {
    const done = Deferred.makeUnsafe<void>();
    adopting.set(threadId, { batchId, done });
    return () => {
      if (adopting.get(threadId)?.done === done) adopting.delete(threadId);
      Deferred.doneUnsafe(done, Effect.void);
    };
  };
  const waitForBase = (threadId: ThreadId, own?: CadBatchId) => {
    const previous = adopting.get(threadId);
    return previous && previous.batchId !== own ? Deferred.await(previous.done) : Effect.void;
  };

  // A display-only download can outlive the merge. Stop it before it can save
  // over the next batch's model or keep the preview workspace locked.
  const panelDrawings = new Map<CadBatchId, Pick<PendingDrawing, "microversionId" | "faces">>();
  const dropModel = ({ threadId, saved }: Pick<Job, "threadId" | "saved">) =>
    Effect.suspend(() => {
      const { batchId } = saved.batch;
      panelDrawings.get(batchId)?.faces.interruptUnsafe();
      panelDrawings.delete(batchId);
      return models.dropBatch({ threadId, batchId });
    }).pipe(logOnly("Could not drop the shape of a CAD batch"));
  /** After a merge. It goes only once nobody is told to look at it any more. */
  const dropShape = (job: Job) =>
    Effect.suspend(() =>
      job.saved.checked?.modelId === undefined ? Effect.void : job.set(withoutModel(job.saved)),
    ).pipe(
      Effect.andThen(dropModel(job)),
      logOnly("Could not note that the shape of a CAD batch is gone"),
    );

  /** The branch's version, which can be somebody else's, but none from before our own last write. */
  const readVersion = (
    { onshape, saved }: Pick<Job, "onshape" | "saved">,
    branchId: OnshapeWorkspaceId,
  ) =>
    untilConfirmed(onshape.microversion(branchId).pipe(rejected("check")), (version) =>
      isBeforeOurs(saved, version),
    );
  /** The branch's history once it goes on from `since` with so many entries, whoever made them. */
  const readHistory = (
    { onshape }: Pick<Job, "onshape">,
    branchId: OnshapeWorkspaceId,
    { since, writes }: { readonly since: OnshapeMicroversionId | null; readonly writes: number },
  ) =>
    untilConfirmed(
      onshape.history(branchId).pipe(rejected("check")),
      (history) => history.findIndex(({ before }) => before === since) + 1 < writes,
    );

  /** The branch's version before it is read, so that a later edit shows. */
  const seeBranch = Effect.fn("CadBatches.seeBranch")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const microversionId = yield* readVersion(job, branchId);
    if (job.saved.firstSeen === undefined) {
      // The answer to a write names the version the branch then has. Another one is someone else's work.
      const { versionAfter: asLeft = job.saved.batch.checkedAgainst } = job.saved;
      yield* job.set({ ...job.saved, firstSeen: asLeft ?? microversionId });
    }
    return microversionId;
  });
  /** Onshape rebuilds a changed part for this. In a large one that takes up to a minute. */
  const readBranchFeatures = (job: Job, branchId: OnshapeWorkspaceId) =>
    untilConfirmed(job.onshape.features(branchId).pipe(rejected("check")), (read) =>
      isBeforeOurs(job.saved, read.microversionId),
    );
  const readBranch = Effect.fn("CadBatches.readBranch")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const microversionId = yield* seeBranch(job, branchId);
    return { microversionId, now: yield* readBranchFeatures(job, branchId) };
  });

  /**
   * The draft may know ids of picks that main has lost since. So before an edit is blamed, main itself
   * is read, if it is still what the branch was made from.
   */
  const findLost = Effect.fn("CadBatches.findLost")(function* (
    job: Job,
    start: Features,
    now: Features,
  ) {
    const lost = lostIn(job.saved, start, now);
    if (lost.every(({ isNew }) => isNew)) return lost;
    // Only another look at the branch can tell more.
    if (lacksIds(now) && !lacksIds(start)) return lost;
    const main = Option.getOrNull(yield* Effect.option(job.onshape.features(job.mainId)));
    if (main === null || main.microversionId !== job.saved.batch.checkedAgainst) return lost;
    if (lacksIds(main.features) && lacksIds(now)) {
      // Not even the answers show one: main has lost every pick there is, and only one that the draft
      // chose is to blame. Otherwise these lists only left the ids out.
      const isAllLost = lacksIds(Object.values(job.saved.answers ?? {}));
      return isAllLost ? lostIn(job.saved, main.features, now, true) : lost;
    }
    return lostIn(job.saved, main.features, now);
  });

  // Edited tabs have their own full check. A retry keeps checks already saved.
  const needsList = (saved: SavedBatch, id: OnshapeElementId) =>
    !saved.siblings?.some(({ plan }) => plan.source.elementId === id) &&
    !saved.tables?.checked.some((one) => one.tab === id && one.hasWarning !== undefined);

  /** The other Part Studios that have one of the changed tables on the branch. Null when no table changes. */
  const findUsers = Effect.fn("CadBatches.findUsers")(function* (
    { saved }: Job,
    branchId: OnshapeWorkspaceId,
    microversionId: OnshapeMicroversionId,
    click: Job,
  ) {
    const changed = changedTables(saved).map(({ before }) => before.elementId);
    if (changed.length === 0) return null;
    const { tabs, uses } = yield* readUses({
      bridge,
      source: saved.batch.plan.source,
      accountId: saved.accountId,
      workspaceId: branchId,
      microversionId,
      tables: changed,
    });
    const found = usersOf(uses, changed);
    const { accountId, batch } = saved;
    const sent = click.saved;
    const remaining = found.users.filter(({ id }) => needsList(saved, id));
    // Workspace reads share the desktop's write queue. A proven write lets us
    // read immutable lists beside the selected studio, leaving one slot for it.
    const lists = Effect.forEach(
      remaining,
      ({ id }) =>
        BatchOnshape.make({ bridge, source: { ...batch.plan.source, elementId: id }, accountId })
          .listAt(microversionId)
          .pipe(
            Effect.result,
            Effect.map((answer) => [id, answer] as const),
          ),
      { concurrency: 3 },
    ).pipe(Effect.map((entries) => new Map(entries)));
    const stopped = SubscriptionRef.changes(click.ref).pipe(
      Stream.filter(() => isTakenBack(sent)),
      Stream.runHead,
      Effect.as(null),
    );
    const early =
      found.unread ||
      !remaining.length ||
      saved.versionAfter !== microversionId ||
      !isAllProven(saved) ||
      isTakenBack(sent)
        ? null
        : yield* sent.agreed ? Effect.raceFirst(lists, stopped) : lists;
    return { tabs, ...found, early, microversionId };
  });

  /**
   * Looks at every other Part Studio that the new values change. Null when they change none, because main
   * had them already, or there are none. Whatever cannot be looked at stops the send.
   */
  const checkOthers = Effect.fn("CadBatches.checkOthers")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    reading: ReturnType<typeof findUsers>,
  ) {
    const found = yield* reading;
    if (found === null) return null;
    const { tabs, users, unread } = found;
    const { accountId, batch } = job.saved;
    const { source } = batch.plan;
    const failed = (name: string, problems: ReadonlyArray<CadFeatureProblem>) =>
      new BatchStopped({ failure: { _tag: "other-part-studio", name, problems } });
    if (unread !== null) return yield* failed(unread.name, []);
    if (users.length === 0) return null;

    const seen = () =>
      job.saved.tables?.checked.filter((one) => one.hasWarning !== undefined) ?? [];
    for (const { id, name, names } of users) {
      if (!needsList(job.saved, id)) continue;
      const onshape = BatchOnshape.make({
        bridge,
        source: { ...source, elementId: id },
        accountId,
      });
      // Stop leaves the branch for manual review. Discard speculative answers
      // and finish that check with ordinary workspace reads.
      const early = !isTakenBack(job.saved) && found.early?.get(id);
      const read = early
        ? Effect.fromResult(early)
        : untilConfirmed(onshape.features(branchId), (list) =>
            isBeforeOurs(job.saved, list.microversionId),
          );
      const now = yield* read.pipe(
        Effect.catchIf(BatchOnshape.isRejected, () => Effect.fail(failed(name, []))),
      );
      if (now.microversionId !== found.microversionId)
        return yield* early ? failed(name, []) : stopped("branch-changed");
      // Features below the bar have no state. They are not built in main either.
      let hasWarning = false;
      const problemsHere = now.features.filter(({ featureId }) => {
        const status = now.statuses[featureId] ?? "UNKNOWN";
        return (
          status === "ERROR" || status === "WARNING" || (now.isRolledToEnd && status === "UNKNOWN")
        );
      });
      if (problemsHere.length > 0) {
        const { checkedAgainst } = batch;
        if (checkedAgainst === null) return yield* failed(name, []);
        // A teammate can save in the meantime. Compare against the actual branch point.
        const main = yield* onshape.features(job.mainId).pipe(
          Effect.filterOrElse(
            (read) => read.microversionId === checkedAgainst,
            () => onshape.listAt(checkedAgainst),
          ),
          Effect.catchIf(
            BatchOnshape.isRejected,
            Effect.fnUntraced(function* (error) {
              const isGone =
                error.status === 404 &&
                (yield* job.onshape.microversion(job.mainId).pipe(rejected("check"))) !==
                  checkedAgainst;
              return isGone ? null : yield* failed(name, []);
            }),
          ),
        );
        // Only the same problem on the same feature in the main we checked is old.
        if (main !== null && main.microversionId !== checkedAgainst) return yield* failed(name, []);
        const previousIds = new Set(idsOf(main?.features ?? []));
        const changed = problemsHere.filter(
          ({ featureId }) =>
            main !== null &&
            (!previousIds.has(featureId) ||
              (main.statuses[featureId] ?? "UNKNOWN") !== (now.statuses[featureId] ?? "UNKNOWN")),
        );
        const news = changed.filter(({ featureId }) => now.statuses[featureId] === "ERROR");
        if (news.length > 0) {
          const reasons = yield* Effect.option(onshape.failureReasons(branchId, idsOf(news)));
          const problems = news.map((feature): CadFeatureProblem => ({
            featureId: feature.featureId,
            name: shownName(feature),
            featureType: feature.featureType,
            status: "ERROR",
            reason: null,
            parameterId: null,
            operationIndex: null,
            brokenBefore: false,
            ...Option.getOrUndefined(reasons)?.get(feature.featureId),
          }));
          return yield* failed(name, problems);
        }
        // An unreadable result is not permission to merge. Let the user try the check again.
        if (changed.some(({ featureId }) => now.statuses[featureId] !== "WARNING"))
          return yield* failed(name, []);
        hasWarning = changed.length > 0;
      }
      const { tables } = job.saved;
      const isUnaffected = !hasWarning && !mayUse(now.features, names);
      const checked = [
        ...seen(),
        { tab: id, isRolledBack: !now.isRolledToEnd, isUnaffected, hasWarning },
      ];
      if (tables) yield* job.set({ ...job.saved, tables: { ...tables, checked } });
    }
    const affected = users.filter(
      ({ id }) => !seen().some(({ tab, isUnaffected }) => tab === id && isUnaffected),
    );
    if (affected.length === 0) return null;
    const hiding = affected.flatMap(({ id, name }) =>
      seen().some(({ tab, isRolledBack }) => tab === id && isRolledBack) ? name : [],
    );
    const assemblies = tabs.flatMap(({ elementType, name }) =>
      elementType === "ASSEMBLY" ? name : [],
    );
    const warnings = affected.flatMap(({ id, name }) =>
      seen().some((one) => one.tab === id && one.hasWarning) ? name : [],
    );
    return {
      partStudios: affected.map(({ name }) => name),
      notChecked: hiding,
      ...(assemblies.length > 0 && { assemblies }),
      ...(warnings.length > 0 && { warnings }),
    };
  });

  /** The assembly that parts were placed on, as a workspace has it now, with that workspace's version. */
  const readRobot = ({ saved: { accountId } }: Job, on: CadPlacedOn, id: OnshapeWorkspaceId) =>
    readPieces({ bridge, accountId, tab: { ...on, workspaceId: id } });
  const readRobotOnBranch = (job: Job, on: CadPlacedOn, branchId: OnshapeWorkspaceId) =>
    untilConfirmed(
      readRobot(job, on, branchId).pipe(
        Effect.catchTags({ CadRequestError: () => Effect.fail(stopped("assembly-missing")) }),
      ),
      ({ microversionId }) => isBeforeOurs(job.saved, microversionId),
    );

  /** Of these copies, the ones that an assembly has. */
  const presentIn = ({ pieces }: Pick<CadAssembly, "pieces">, ids: Record<string, CadPlacedPart>) =>
    new Map(
      pieces.flatMap(({ path: [id, ...inside] }) =>
        id !== undefined && inside.length === 0 && ids[id] !== undefined
          ? [[id, ids[id]] as const]
          : [],
      ),
    );

  /**
   * Main's assembly as the branch got it, before anything is written to it. Says false when the batch ends
   * here, because main has the placed parts by now or may have them, after a merge that nobody heard of.
   */
  const findRobot = Effect.fn("CadBatches.findRobot")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { places, earlierPlaces = {} } = job.saved;
    const { placed } = job.saved.batch.plan;
    if (places === undefined || placed === undefined || places.start !== null) return true;
    const { on } = placed;
    const { microversionId, ...start } = yield* readRobotOnBranch(job, on, branchId);
    if (microversionId !== job.saved.batch.checkedAgainst) return yield* stopped("branch-changed");
    if (presentIn(start, places.inserted).size > 0) {
      const merged = { mergedInto: null, microversionId, unchecked: true };
      yield* job.noteInMain;
      yield* job.setState({ _tag: "merged-unverified", ...merged, ...inDoubt(job.saved) });
      return false;
    }
    const sent = [...presentIn(start, earlierPlaces).values()];
    const earlier = places.parts.find(({ placedId }) =>
      sent.some((part) => part.placedId === placedId),
    );
    if (earlier !== undefined) {
      yield* placedSends.settle({ threadId: job.threadId, on, sent });
      return yield* stopped("already-placed", null, earlier.name);
    }
    // Nobody can tell a part that came by a lost insert from one that a teammate added. So the user looks.
    const { unsureInserts = [], askedAbout } = job.saved;
    const answered = askedAbout?.revision === placed.revision ? askedAbout.pieceIds : [];
    const isSettled = new Set([...answered, ...insertedIn(places), ...Object.keys(earlierPlaces)]);
    const found = unsureInserts.flatMap((one) => mayBeThere(start, one, isSettled));
    const doubts = places.parts.flatMap((part) => {
      const pieces = found.flatMap((one) => (one.placedId === part.placedId ? one.pieces : []));
      return pieces.length === 0 ? [] : [{ name: part.name, pieces }];
    });
    if (doubts.length > 0) {
      const part = doubts.map(({ name }) => name).join(", ");
      const failure = { _tag: "stopped", reason: "maybe-placed", part } as const;
      yield* job.set({
        ...withState(job.saved, { _tag: "failed", failure }),
        askedAbout: {
          revision: placed.revision,
          pieceIds: [...new Set([...answered, ...doubts.flatMap(({ pieces }) => pieces)])],
        },
      });
      return false;
    }
    yield* job.set({ ...job.saved, places: { ...places, start } });
    return true;
  });

  /** What to insert for each placed part, with the ids that the branch has for them. */
  const findInserts = Effect.fn("CadBatches.findInserts")(function* (
    job: Job,
    { microversionId, now, modelId }: PlacesOn,
  ) {
    const { places, batch } = job.saved;
    const { source } = batch.plan;
    const { parts = [], bodies = [] } = places ?? {};
    const inOnshape: ReadonlyArray<DraftBody> =
      modelId === null || bodies.length === 0
        ? []
        : yield* placedSends.bodiesIn({ modelId, buildOrder: idsOf(now.features) });
    const hasMainMoved = batch.checkedAgainst !== source.microversionId;
    const listed = new Map<OnshapeElementId, ReadonlyArray<string>>();
    return yield* Effect.forEach(
      parts,
      Effect.fnUntraced(function* ({ part, name, place }) {
        if (part._tag === "draft") {
          const found = findBody(part, bodies, inOnshape, batch.featureIds);
          if ("reason" in found) return yield* stopped(found.reason, null, name);
          const own = { ...source, microversionId, versionId: null, configuration: "default" };
          const { partId } = found;
          // In another size, drawn without all of the changes, or changed by somebody else since the sync.
          const isAsDrawn = found.isAsDrawn && places?.isWhole === true && !hasMainMoved;
          return { source: own, partId, place, isAsDrawn } satisfies Insert & {
            isAsDrawn: boolean;
          };
        }
        const { documentId, elementId, versionId, configuration } = part.source;
        // How to ask for one is not known, and it would come in as the usual one.
        if (configuration !== "default") return yield* stopped("placed-part-unclear", null, name);
        // One at a version is there for good.
        if (versionId === null) {
          const known =
            listed.get(elementId) ??
            (yield* job.onshape.parts(microversionId, elementId).pipe(
              Effect.map((parts) => parts.map(({ partId }) => partId)),
              rejected("check"),
            ));
          listed.set(elementId, known);
          if (documentId !== source.documentId || !known.includes(part.partId))
            return yield* stopped("placed-part-gone", null, name);
        }
        const { source: from, partId } = part;
        // The robot shows it as it was at the last sync, and this very send may change it.
        const isChanged =
          (elementId === source.elementId && batch.plan.operations.length > 0) ||
          batch.plan.otherParts?.some((part) => part.source.elementId === elementId) === true ||
          (batch.plan.variableChanges ?? []).length > 0 ||
          // Then the shape on screen may be the one from when it was placed.
          part.source.microversionId !== batch.checkedAgainst;
        const isAsDrawn = versionId !== null || !isChanged;
        return { source: from, partId, place, isAsDrawn };
      }),
    );
  });

  /**
   * Names and colors the branch's parts, once their features are checked. One that Onshape does not have,
   * or that could not be told apart, is left out and said: a wrong name would be worse than none. Null when
   * there is nothing to name. Cut off after the first save, applying starts over on a new branch.
   */
  const sendLooks = Effect.fn("CadBatches.sendLooks")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    { microversionId, now, modelId }: PlacesOn,
  ) {
    const { looks, batch } = job.saved;
    const { partLooks = [], operations, source } = batch.plan;
    if (looks === undefined || partLooks.length === 0) return null;
    const inOnshape =
      modelId === null
        ? []
        : yield* placedSends.bodiesIn({ modelId, buildOrder: idsOf(now.features) });
    const parts = yield* job.onshape
      .parts(microversionId, source.elementId)
      .pipe(rejected("check"));
    const partIdOf = (look: CadPartLook) => {
      const { madeBy, nth } = look;
      if (looks.bodies.length > 0) {
        // Another body can have its number by now.
        const here = bodyFor(look, looks.bodies);
        if (here === null) return null;
        const wanted = { _tag: "draft", madeBy, nth, since: 0 } as const;
        const body = findBody(wanted, looks.bodies, inOnshape, batch.featureIds);
        if (!("partId" in body)) return null;
        // The feature's only one there can be another one too, after somebody's change in main.
        const there = inOnshape.find(({ partId }) => partId === body.partId);
        const isIt = there && isAround(there.box, here.box) && isAround(there.box, look.given);
        return isIt ? body.partId : null;
      }
      // This computer has no shape to compare with, so Onshape's has to do.
      const there = bodyFor({ ...look, madeBy: batch.featureIds[madeBy] ?? madeBy }, inOnshape);
      return there?.partId ?? null;
    };
    const found = partLooks.flatMap((wanted) => {
      const { madeBy, nth, given: _, ...look } = wanted;
      const id = partIdOf(wanted);
      const part = parts.find(({ partId }) => partId === id);
      if (part === undefined || !BatchOnshape.isPartId(part.partId)) return [];
      const sent = { partId: part.partId, ...look };
      const isAsBefore = hasLook(parts, { ...sent, isAsBefore: false });
      return [{ madeBy, nth, part, sent: { ...sent, isAsBefore } }];
    });
    const isFound = ({ madeBy, nth }: CadPartLook) =>
      found.some((one) => one.madeBy === madeBy && one.nth === nth);
    const nameOf = new Map(job.saved.workingFeatures.map((one) => [one.featureId, shownName(one)]));
    const incomplete =
      modelId === null ||
      parts.some(
        ({ partId }) => !inOnshape.some((body) => body.partId === partId && body.part !== null),
      );
    const check = {
      count: found.length,
      ...(incomplete && found.length < partLooks.length && { incomplete: true as const }),
      missing: partLooks.flatMap((look) =>
        isFound(look)
          ? []
          : {
              madeBy: look.madeBy,
              nth: look.nth,
              name: look.name ?? nameOf.get(look.madeBy) ?? look.madeBy,
            },
      ),
    };
    const news = found.filter(({ sent }) => !sent.isAsBefore);
    const sent = found.map((one) => one.sent);
    if (news.length === 0) {
      yield* job.set({ ...job.saved, looks: { ...looks, sent } });
      return { microversionId, modelId, looks: check };
    }
    if ((yield* readVersion(job, branchId)) !== microversionId)
      return yield* stopped("branch-changed");
    // Not `checking`, because then every change is on the branch.
    const applying = { _tag: "applying", appliedOperations: operations.length } as const;
    yield* job.set({
      ...withState(job.saved, applying),
      looks: { ...looks, isSending: true, sent },
    });
    let after = microversionId;
    for (const group of Arr.chunksOf(news, WRITES_PER_LOOK)) {
      let writes = 0;
      for (const { part, sent: look } of group) {
        if (yield* mustStop(job)) break;
        yield* job.onshape.setLook(branchId, part, look).pipe(rejected("look"));
        writes += 1;
      }
      if (writes === 0) return null;
      // One entry for each call, on the version before them, or somebody else has worked there meanwhile.
      const history = yield* readHistory(job, branchId, { since: after, writes });
      const own = history.slice(0, writes);
      if (own.length < writes || own.at(-1)?.before !== after)
        return yield* stopped("branch-changed");
      const isWhole = isChain(own, after);
      after = history[0].microversionId;
      const named = own
        .toReversed()
        .reduce((saved, one) => wrote(saved, one.microversionId), job.saved);
      const next = lookedAt(named, after);
      yield* job.set({ ...(isWhole ? withProof(job.saved, next) : next), firstSeen: after });
      if (yield* mustStop(job)) return null;
    }
    yield* job.setState({ _tag: "checking" });
    const named = yield* job.onshape.parts(after, source.elementId).pipe(rejected("check"));
    if (!sent.every((look) => hasLook(named, look))) return yield* stopped("unexpected-result");
    // What the user looks at before they merge has them too. A shape is worth having, not worth failing for.
    const shown = yield* models
      .lookBatch({
        threadId: job.threadId,
        batchId: batch.batchId,
        looks: new Map(sent.map((look) => [look.partId, look])),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not name the parts of a batch's shape", { error }).pipe(
            Effect.as(modelId),
          ),
        ),
      );
    return { microversionId: after, modelId: shown, looks: check };
  });

  /** The branch with everything else on it, checked, and the model of its shape. */
  interface PlacesOn {
    readonly microversionId: OnshapeMicroversionId;
    readonly now: BatchOnshape.BranchFeatures;
    readonly modelId: string | null;
  }

  const inWords = ({ name, meters, degrees }: HoldMove) => ({
    name,
    millimeters: meters * 1_000,
    degrees,
  });
  const holdsFailure = (
    holds: ReadonlyArray<{ readonly name: string }>,
    faults: ReadonlyArray<HoldFault>,
  ): CadBatchFailure => ({
    _tag: "holds-change-others",
    parts: holds.map(({ name }) => name),
    moved: faults.flatMap((fault) => (fault._tag === "moved" ? inWords(fault) : [])),
    changed: [
      ...new Set(
        faults.flatMap((fault) =>
          fault._tag === "moved" || fault._tag === "not-said" ? [] : fault.name,
        ),
      ),
    ],
    isUnreadable: faults.some(({ _tag }) => _tag === "not-said"),
  });
  /**
   * Holds the new parts to what the user said, and makes sure that this and nothing else is what came of it. Every
   * version stays readable, so what the robot was before the send is read here too. Stops with all that differs.
   */
  const sendHolds = Effect.fn("CadBatches.sendHolds")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    input: {
      /** With the new parts, and nothing held yet. */
      readonly robot: Pick<CadAssembly, "sources" | "pieces"> & {
        readonly microversionId: OnshapeMicroversionId;
      };
      readonly inserts: ReadonlyArray<Insert>;
      /** Onshape's ids of the new parts, in the same order. */
      readonly ids: ReadonlyArray<string>;
    },
  ) {
    const { robot, inserts, ids } = input;
    const { places, batch } = job.saved;
    const { placed, source, operations, variableChanges = [] } = batch.plan;
    const parts = places?.parts ?? [];
    const holds = parts.flatMap(({ hold, name }, at) =>
      hold === undefined ? [] : [{ name, members: [ids[at]!, hold.to] as const }],
    );
    if (placed === undefined || holds.length === 0 || batch.checkedAgainst === null) return null;
    const { elementId } = placed.on;
    const read = (microversionId: OnshapeMicroversionId) =>
      job.onshape.robotAt(elementId, microversionId).pipe(rejected("check"));
    const [start, before] = [yield* read(batch.checkedAgainst), yield* read(robot.microversionId)];
    const stop = (faults: ReadonlyArray<HoldFault>) =>
      Effect.andThen(
        Effect.logWarning("Holding new parts would change something else.", { faults }),
        new BatchStopped({ failure: holdsFailure(holds, faults) }),
      );
    const inTheWay = checkHoldable({
      start,
      before,
      inserted: ids,
      holds: holds.map(({ members }) => members),
    });
    if (inTheWay.length > 0) return yield* stop(inTheWay);
    // Both answers about the robot have to have each of them where it was placed.
    const inFull = yield* readDefinition(before.definition).pipe(rejected("check"));
    if (!inserts.every((insert, at) => findPart(inFull, insert, ids[at]) !== undefined))
      return yield* stopped("unexpected-result");
    const adrift = parts.find(({ hold }) => hold !== undefined && !isHoldable(inFull, hold));
    if (adrift !== undefined) return yield* stopped("hold-target-gone", null, adrift.name);

    const applying = { _tag: "applying", appliedOperations: operations.length } as const;
    yield* job.setState(applying);
    const groups: Array<{ readonly id: string; readonly members: readonly [string, string] }> = [];
    let after = robot.microversionId;
    for (const some of Arr.chunksOf(holds, WRITES_PER_LOOK)) {
      for (const { name, members } of some) {
        const id = yield* job.onshape
          .holdPart(branchId, elementId, { name: `${name}, held by Weaver`, members })
          .pipe(rejected("hold"));
        groups.push({ id, members });
      }
      // One entry for each call, on the version before them, or somebody else has worked there meanwhile.
      const history = yield* readHistory(job, branchId, { since: after, writes: some.length });
      const own = history.slice(0, some.length);
      if (own.length < some.length || own.at(-1)?.before !== after)
        return yield* stopped("branch-changed");
      const isOwn = isChain(own, after);
      after = history[0].microversionId;
      const saved = own
        .toReversed()
        .reduce((all, one) => wrote(all, one.microversionId), job.saved);
      const next = { ...lookedAt(saved, after), firstSeen: after };
      yield* job.set(isOwn ? withProof(job.saved, next) : next);
    }
    yield* job.setState({ _tag: "checking" });
    // A new size can change any Part Studio of the document.
    const own = robot.sources.flatMap((one) =>
      one.documentId === source.documentId && one.versionId === null ? one.elementId : [],
    );
    const edited =
      variableChanges.length > 0
        ? [source.elementId, ...own]
        : operations.length > 0
          ? [source.elementId]
          : [];
    // A color changes nothing that Onshape says of a robot.
    const named = (job.saved.looks?.sent ?? []).flatMap(({ partId, name }) =>
      name === undefined ? [] : [{ elementId: source.elementId, partId }],
    );
    const end = yield* read(after);
    const { faults, moved } = checkHolds({
      start,
      before,
      after: end,
      inserted: ids,
      groups,
      edited,
      renamed: named,
    });
    if (faults.length > 0) return yield* stop(faults);
    return {
      microversionId: after,
      held: { count: holds.length, moved: moved.map(inWords) },
      fingerprint: fingerprintOf(end)!,
    };
  });

  /**
   * Puts the placed parts on the branch's assembly and compares all of it with what it was. Null when there
   * are none. Cut off after the first save, applying starts over on a new branch, because nobody knows
   * what is on this one.
   */
  const sendPlaces = Effect.fn("CadBatches.sendPlaces")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    branch: PlacesOn,
  ) {
    const { places, batch } = job.saved;
    const { placed, operations } = batch.plan;
    if (places === undefined || placed === undefined || places.start === null) return null;
    const { on } = placed;
    const inserts = yield* findInserts(job, branch);
    const double = findTwice(inserts);
    if (double !== -1) return yield* stopped("placed-twice", null, places.parts[double]!.name);
    // Read already, when the branch is still as it was made. Asked now, because this is right before the insert.
    const before =
      branch.microversionId === batch.checkedAgainst
        ? {
            ...places.start,
            microversionId: yield* readVersion(job, branchId),
          }
        : yield* readRobotOnBranch(job, on, branchId);
    if (before.microversionId !== branch.microversionId) return yield* stopped("branch-changed");
    const twice = inserts.findIndex((insert) => findPart(before, insert) !== undefined);
    if (twice !== -1) return yield* stopped("already-placed", null, places.parts[twice]!.name);
    // Before anything goes on it, because another part can have its place by now.
    const adrift = places.parts.find(({ hold }) => hold !== undefined && !isHoldable(before, hold));
    if (adrift !== undefined) return yield* stopped("hold-target-gone", null, adrift.name);

    // Not `checking`, because then every change is on the branch.
    const applying = { _tag: "applying", appliedOperations: operations.length } as const;
    const placedIds = places.parts.map(({ placedId }) => placedId);
    const { unsureInserts = [] } = job.saved;
    yield* job.set({
      ...withState(job.saved, applying),
      places: { ...places, isSending: true },
      unsureInserts: [...unsureInserts, unsureInsert(before, inserts, placedIds)],
    });
    const ids = yield* job.onshape
      .insertParts(branchId, on.elementId, inserts)
      .pipe(rejected("place"));
    // One that was there would be taken for the new part, and that for sent.
    const wasThere = new Set(before.pieces.map(({ path }) => path[0]));
    if (new Set(ids).size < ids.length || ids.some((id) => wasThere.has(id)))
      return yield* stopped("unexpected-result");
    const inserted = {
      ...places.inserted,
      ...Object.fromEntries(ids.map((id, at) => [id, places.parts[at]!])),
    };
    yield* job.set({
      ...job.saved,
      places: { ...places, isSending: true, inserted },
      // Without this one. What became of an earlier one is still not known.
      unsureInserts,
    });
    yield* job.setState({ _tag: "checking" });
    // Onshape does not say which version came of it, as with tables.
    const [last] = yield* readHistory(job, branchId, { since: before.microversionId, writes: 1 });
    if (last.before !== before.microversionId) return yield* stopped("branch-changed");
    const { microversionId } = last;
    const next = withProof(job.saved, wrote(job.saved, microversionId));
    yield* job.set({ ...next, firstSeen: microversionId });

    const after = yield* readRobotOnBranch(job, on, branchId);
    if (after.microversionId !== microversionId) return yield* stopped("branch-changed");
    const isAllThere = inserts.every(
      (insert, at) => findPart(after, insert, ids[at]) !== undefined,
    );
    const isOnlyThat = changesBetween(before, after).every(
      ({ change, pieceId }) => change === "added" && ids.includes(pieceId),
    );
    if (!isAllThere || !isOnlyThat) return yield* stopped("unexpected-result");
    const holds = yield* sendHolds(job, branchId, { robot: after, inserts, ids });
    // The user has to see the robot as it is by now before they merge, also when only a part's shape changed.
    if (places.seenAt !== batch.checkedAgainst)
      yield* placedSends.refresh({ threadId: job.threadId, on });
    return {
      microversionId: holds?.microversionId ?? microversionId,
      placed: {
        count: inserts.length,
        others: countParts(before),
        maybeDifferent: places.parts.flatMap(({ name }, at) =>
          inserts[at]!.isAsDrawn ? [] : name,
        ),
        changedSinceSync: changesBetween(places.seen, places.start),
        alsoChanged: changesBetween(places.start, before),
        ...(holds && { held: holds.held }),
      },
      ...(holds && { fingerprint: holds.fingerprint }),
    };
  });

  // An open draft can still be rebuilding locally when Send starts. Its drawing
  // is independent of whether the merge needs a shape for comparison.
  type Panel = SubscriptionRef.SubscriptionRef<BranchPreview | null>;
  // A tool save and a complete local drawing share one timer per revision.
  // Only an actual tool save can bypass the manual size Undo delay.
  type EditOrigin = "agent" | "manual";
  const quietEdits = new Map<ThreadId, { revision: number; origin: EditOrigin }>();
  const quietRevision = (threadId: ThreadId) => quietEdits.get(threadId)?.revision;
  // Only a viewer missing a drawing listens here. The tool and a complete
  // local part never receive an unchecked picture.
  const quietPictures = new WeakMap<
    Fiber.Fiber<unknown, unknown>,
    Deferred.Deferred<BranchPreview>
  >();
  const pictureFor = (check: Fiber.Fiber<unknown, unknown>) => {
    const known = quietPictures.get(check);
    if (known) return known;
    const picture = Deferred.makeUnsafe<BranchPreview>();
    quietPictures.set(check, picture);
    return picture;
  };
  const lastRefusal = new Map<ThreadId, CadDraftVerdict>();
  // A viewer can retry only the unavailable answer it opened with. Replacing
  // the part or placing it again in the assembly does not open a new viewer.
  type OpenPanels = Map<Panel, Extract<CadDraftPreview, { _tag: "unavailable" }> | null>;
  const panels = new Map<ThreadId, OpenPanels>();
  const showDrawing = Effect.fn("CadBatches.showDrawing")(function* (
    job: Job,
    microversionId: OnshapeMicroversionId,
    model: NonNullable<Effect.Success<ReturnType<typeof saveShape>>>,
  ) {
    const { batchId, plan, featureIds } = job.saved.batch;
    const sent = yield* SubscriptionRef.get(job.ref);
    if (
      sent?.batch.batchId !== batchId ||
      sent.notApplied?.length ||
      sent.versionAfter !== microversionId ||
      !isAllProven(sent) ||
      sent.batch.checkedAgainst !== plan.source.microversionId ||
      plan.otherParts?.length ||
      !["checking", "ready-to-merge", "merging", "merged-unverified", "merged"].includes(
        sent.batch.state._tag,
      )
    )
      return;
    const current = yield* mirror.readDraft({ threadId: job.threadId });
    if (
      !current.manifest ||
      !isFrom(sent, current.manifest.source) ||
      current.manifest.accountId !== sent.accountId ||
      current.manifest.apiVersion !== sent.apiVersion ||
      current.workingFilesProblem ||
      current.revision !== plan.draftRevision
    )
      return;
    const picture: BranchPreview = {
      _tag: "ready",
      ...(sent.previewThread && {
        checking: true as const,
        ...(model.identities && { partIds: model.partIds }),
      }),
      draftRevision: plan.draftRevision,
      modelId: model.modelId,
      batchId,
      microversionId,
      featureIds,
    };
    if (sent.previewThread && quietRevision(job.threadId) === plan.draftRevision) {
      const check = yield* FiberMap.get(quietChecks, job.threadId);
      if (Option.isSome(check)) yield* Deferred.succeed(pictureFor(check.value), picture);
      return;
    }
    for (const panel of panels.get(job.threadId)?.keys() ?? [])
      yield* SubscriptionRef.set(panel, picture);
  });

  /** Judges the whole branch once every step is sent. What Onshape answered to a write proves little. */
  const checkBranch = Effect.fn("CadBatches.checkBranch")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    start: Features,
    alreadyRead: Effect.Success<ReturnType<typeof readBranch>> | null,
    sibling = false,
    picture?: SavedBatch["picture"],
    joined?: Pick<Drawing, "reads" | "verified" | "pending" | "early">,
  ) {
    yield* job.setState({ _tag: "checking" });
    // A refused write stops the check before names or colors can be applied.
    // The same geometry read can still show the earlier edits in that case.
    const drawing =
      job.saved.previewThread !== undefined &&
      (!job.saved.batch.plan.partLooks?.length ||
        (!!job.saved.notApplied?.length && !job.saved.siblings?.length)) &&
      !job.saved.siblings?.some((tab) => tab.plan.partLooks?.length);
    const microversionId =
      alreadyRead?.microversionId ??
      (drawing ? job.saved.versionAfter : null) ??
      (yield* seeBranch(job, branchId));
    const active = drawingNow.get(job.saved.batch.plan.source.documentId);
    if (
      !sibling &&
      !drawing &&
      sizeClick(job.saved) &&
      (yield* trySizeSend(
        job,
        branchId,
        microversionId,
        joined?.early?.list,
        alreadyRead?.now ?? picture?.list,
      ))
    )
      return;
    if (
      drawing &&
      !sibling &&
      active?.job === job &&
      active.release &&
      (yield* Effect.raceFirst(
        Deferred.await(active.joining).pipe(Effect.map((click) => sizeClick(click.saved))),
        Deferred.await(active.release).pipe(Effect.as(false)),
      ))
    ) {
      active.early = { microversionId };
      return;
    }
    const visible =
      !drawing &&
      !sibling &&
      !picture &&
      !job.saved.siblings?.length &&
      !job.saved.looks &&
      !job.saved.places &&
      job.saved.agreed &&
      panels.has(job.threadId) &&
      job.saved.versionAfter === microversionId &&
      job.saved.batch.checkedAgainst === job.saved.batch.plan.source.microversionId;
    const pending = joined?.pending;
    const parts =
      pending?.parts ?? (yield* Effect.cached(readParts(job, microversionId, SHAPE_TIMEOUT)));
    // Both reads trigger the same rebuild. Keep the preview under the document
    // lock. An independent Send can merge before its display-only download ends.
    const draw = saveShape(job, branchId, microversionId, [], parts, false, true).pipe(
      Effect.tap((model) =>
        model
          ? showDrawing(job, microversionId, model).pipe(logOnly("Could not show the drawing"))
          : Effect.void,
      ),
    );
    const { batchId } = job.saved.batch;
    const earlier = !drawing && !sibling ? panelDrawings.get(batchId) : undefined;
    if (earlier && earlier.microversionId !== microversionId) yield* dropModel(job);
    const forPanel = pending?.faces ?? (visible ? yield* Effect.forkIn(draw, scope) : null);
    if (forPanel) panelDrawings.set(batchId, { microversionId, faces: forPanel });
    // Once the desktop starts the feature read it holds the same queue as Send.
    if (yield* obsoletePreview(job)) return;
    // Only reads can be interrupted. A write must finish recording its reply
    // so the next preview or the cleanup pass can prove which branch it owns.
    const cancelled = job.obsolete && Deferred.await(job.obsolete).pipe(Effect.as(null));
    const faces =
      drawing && !sibling
        ? yield* Effect.forkChild(cancelled ? Effect.raceFirst(draw, cancelled) : draw)
        : null;
    // A preview alone never scans the other studios. Start as soon as both
    // the click and proof of the write are in, in either order.
    if (
      drawing &&
      !sibling &&
      active?.job === job &&
      job.saved.versionAfter === microversionId &&
      isAllProven(job.saved) &&
      changedTables(job.saved).length
    ) {
      active.reads = {
        branchId,
        microversionId,
        parts,
        users: yield* Effect.forkIn(
          Deferred.await(active.joining).pipe(
            Effect.flatMap((click) =>
              sizeClick(click.saved)
                ? Effect.succeed(null)
                : findUsers(job, branchId, microversionId, click),
            ),
          ),
          scope,
        ),
      };
    }
    // An eligible click skipped the preview's dependent studio scan.
    // If it fell back to a full check, it still owes that scan.
    const same =
      !(job.saved.agreed && sizeClicks.has(job.saved.agreed)) &&
      joined?.reads?.branchId === branchId &&
      joined.reads.microversionId === microversionId
        ? joined.reads
        : undefined;
    const askedUsers =
      sibling || drawing
        ? null
        : (same?.users ?? (yield* Effect.forkChild(findUsers(job, branchId, microversionId, job))));
    // Send still checks the live branch, its history and every affected tab. Only the
    // selected tab was drawn and its feature states belong to that exact microversion.
    const list = sibling ? undefined : picture?.list;
    // The desktop serializes workspace reads with writes. The preview already
    // proved the exact version in history, so read it off the merge queue.
    const before = job.saved.tables?.start?.[0];
    const canHandOff =
      drawing &&
      !sibling &&
      active?.job === job &&
      active.reads &&
      !job.saved.siblings?.length &&
      !job.saved.batch.plan.operations.length &&
      before &&
      SizeChecks.simpleSizes(before, valuesOf(job.saved));
    const readList = canHandOff
      ? job.onshape.listAt(microversionId).pipe(rejected("check"))
      : readBranchFeatures(job, branchId);
    // A click may arrive halfway through Onshape's rebuild. Keep that read alive
    // through the last tip check so a failure that beats the merge still counts.
    const running = canHandOff ? yield* Effect.forkIn(readList, scope) : null;
    const featureRead =
      running && active
        ? Effect.raceFirst(
            Fiber.join(running),
            Deferred.await(active.joining).pipe(
              Effect.flatMap((click) =>
                sizeClick(click.saved) ? Effect.succeed(null) : Effect.never,
              ),
            ),
          )
        : readList;
    const now =
      alreadyRead?.now ??
      (list?.microversionId === microversionId
        ? list
        : yield* cancelled ? Effect.raceFirst(featureRead, cancelled) : featureRead);
    if (!now) {
      if (running && active?.release) active.early = { microversionId, list: running };
      else running?.interruptUnsafe();
      return;
    }
    if (active?.job === job && active.reads) {
      if (yield* obsoletePreview(job)) return;
    }

    const { saved } = job;
    if ((saved.siblings?.length || drawing || picture) && now.microversionId !== microversionId)
      return yield* stopped("branch-changed");
    if (picture && picture.microversionId !== microversionId)
      return yield* stopped("branch-changed");
    if (!now.isRolledToEnd && !saved.movedRollbackBar) return yield* stopped("rolled-back");

    // Only the live handoff can carry a verdict. A saved picture, even with a
    // list, must be checked again. takePreview has matched the entire draft.
    const verified = joined?.verified?.now === now ? joined.verified : undefined;
    // The live preview already saw the written tables. Its computed rows can
    // load alongside history and the fresh readback, which still gate Send.
    // Elsewhere wait for the first confirmed readback before starting them.
    const startRows =
      now.details &&
      saved.needsVariables &&
      saved.batch.checkedAgainst === saved.batch.plan.source.microversionId
        ? Effect.forkChild(
            PartStudioReads.make(
              bridge,
              { ...saved.batch.plan.source, workspaceId: branchId },
              saved.accountId,
            ).readTables.pipe(Effect.orElseSucceed(() => null)),
          )
        : Effect.succeed(null);
    const earlyRows = verified ? yield* startRows : null;
    const stillLost = verified?.stillLost ?? (yield* findLost(job, start, now.features));
    const { foreign, historyRead, isAllOurs } =
      drawing && isAllProven(saved) && saved.versionAfter === microversionId
        ? { foreign: null, historyRead: null, isAllOurs: true }
        : yield* askHistory(job, branchId, now);
    // A preview compares only our writes. Inconclusive history needs a full comparison.
    if (!verified || !isAllOurs) yield* verifyBranch(job, start, now, stillLost, isAllOurs);
    if (hasOtherWork(saved, microversionId)) return yield* stopped("branch-changed");
    if (foreign !== null) return yield* foreign;
    if (historyRead !== null) job.remember(looked(job.saved, historyRead));
    if (lacksIds(now.features) && stillLost.length > 0) return yield* stopped("picks-unreadable");
    if (!now.isRolledToEnd) return yield* stopped("unexpected-result");
    const variableStudios = sibling ? [] : yield* verifyTables(job, branchId);

    const { problems } = verified ?? (yield* findProblems(job, branchId, now, stillLost));
    if (problems.some(blocks)) {
      // Only the omitted steps failed. The branch and every earlier edit have been
      // checked above. Keep the mesh separate from the evidence Send can adopt.
      const omitted = saved.notApplied;
      if (
        faces &&
        active?.job === job &&
        !saved.siblings?.length &&
        omitted?.[0] &&
        omitted[0].index > 0 &&
        problems.filter(blocks).length === omitted.length
      )
        active.partial = { faces, omitted: omitted.length };
      return yield* new BatchStopped({
        failure: { _tag: "rebuild-failed", problems: problemsIn(job, problems) },
      });
    }
    if (drawing) {
      if (!faces) return;
      // A feature that failed before can still lack a state without blocking the picture.
      const complete = now.features.every(
        ({ featureId }) => (now.statuses[featureId] ?? "UNKNOWN") !== "UNKNOWN",
      );
      // A clicked Send can finish its checks while the preview mesh is still
      // downloading. Transfer this exact read only if the feature list is complete.
      if (
        complete &&
        active?.job === job &&
        !saved.siblings?.length &&
        isAllProven(job.saved) &&
        job.saved.versionAfter === microversionId
      ) {
        active.verified = { now, stillLost, problems };
        if (!faces.pollUnsafe())
          yield* Effect.race(Fiber.await(faces), Deferred.await(active.joining));
        if (active.release && !faces.pollUnsafe()) {
          active.pending = { microversionId, now, faces, parts };
          return;
        }
      }
      const model = yield* Fiber.join(faces);
      if (!model && job.obsolete && (yield* Deferred.isDone(job.obsolete))) return;
      if (!model) return yield* stopped("unexpected-result");
      const { modelId, partIds } = model;
      return yield* job.set({
        ...withState(job.saved, { _tag: "draft" }),
        firstSeen: microversionId,
        picture: {
          modelId,
          partIds,
          microversionId,
          ...(model.identities && { listed: true as const }),
          ...(complete && { list: now }),
        },
      });
    }
    // For the copy after merge only. Finish before any more branch writes.
    const readingRows = verified ? earlyRows : yield* startRows;
    const checkedCopy = Effect.gen(function* () {
      const rows = readingRows ? yield* Fiber.join(readingRows) : undefined;
      return now.details && rows !== null && saved.needsVariables !== undefined
        ? { details: now.details, variableStudios, ...(rows && { variableTables: rows }) }
        : {};
    });
    // One entry for each feature. The doubt is what is new, so it leads.
    const others = new Map(problems.map((problem) => [problem.featureId, problem]));
    const doubts = findDoubts(saved, start, now.features).map((doubt) => {
      const other = others.get(doubt.featureId);
      if (other === undefined) return doubt;
      others.delete(doubt.featureId);
      const also = other.brokenBefore
        ? "It already had a problem before."
        : "Onshape also warns about it, without a reason.";
      return { ...doubt, reason: `${doubt.reason} ${also}` };
    });
    const warnings = [...doubts, ...others.values()];
    const alsoChanges =
      askedUsers === null ? null : yield* checkOthers(job, branchId, Fiber.join(askedUsers));
    const lookForLostParts = (
      version: OnshapeMicroversionId,
      lists: Pick<Parameters<typeof checkAssemblies>[0], "branchParts" | "mainParts">,
    ) =>
      checkAssemblies({
        ...lists,
        bridge,
        source: saved.batch.plan.source,
        accountId: saved.accountId,
        microversionId: version,
        checkedAgainst: saved.batch.checkedAgainst,
      });
    // The shape is for the comparison and for the user's eyes. When neither is going to happen, the merge does not
    // wait for it: that can take as long as all the rest. With a part gone, there is something to see.
    // Only the final document check can publish readiness, after comparing every edited tab.
    yield* waitForBase(job.threadId, saved.batch.batchId);
    // A second Send can replace the first one's restart record while its
    // mesh is still downloading. Recover that base before deciding to skip comparison.
    const { operations, variableChanges = [], partLooks = [], source } = saved.batch.plan;
    if (saved.baseFeatures.length > 0 && operations.length + variableChanges.length > 0) {
      const reading = yield* mirror.resumeShape({
        threadId: job.threadId,
        source,
        accountId: saved.accountId,
      });
      if (reading) yield* Fiber.await(reading);
    }
    const incomparable = saved.siblings?.length || picture ? null : yield* whyIncomparable(job);
    const { batch } = saved;
    const { checkedAgainst } = batch;
    /** What was read for that, so that nothing is asked for twice when the shape is needed after all. */
    let lists: { readonly onBranch: PartsList | null; readonly inMain: PartsList | null } | null =
      null;
    let alreadyLooked: CadAssemblyCheck | null = null;
    if (incomparable !== null && checkedAgainst !== null) {
      const problems = warnings.map((problem) => withPlace(problem, incomparable));
      const found = { problems, shape: incomparable, ...(alsoChanges && { alsoChanges }) };
      const goesOn = ({ saved }: Job) =>
        saved.agreed !== undefined &&
        !isTakenBack(saved) &&
        whyAskAfter(saved, saved.agreed, { _tag: "ready-to-merge", ...found }) === null;
      if (goesOn(job)) {
        const [onBranch, inMain] = yield* Effect.all(
          [
            // As long as with the shape, which gets this list if it is read after all.
            parts,
            readParts(job, checkedAgainst, "10 seconds"),
          ],
          { concurrency: 2 },
        );
        lists = { onBranch, inMain };
        const [branchParts, mainParts] = [onBranch?.identities, inMain?.identities];
        const hasAllParts =
          // Main's parts say nothing of those that the draft makes and a deletion could take as well.
          !deletesParts(batch.plan) &&
          branchParts != null &&
          mainParts != null &&
          [...mainParts.values()].every(
            ({ partId, bodyType }) => branchParts.get(partId)?.bodyType === bodyType,
          );
        if (hasAllParts)
          alreadyLooked = yield* lookForLostParts(microversionId, { branchParts, mainParts });
        const copy = yield* checkedCopy;
        const isUnseen =
          alreadyLooked?.lostParts.length === 0 &&
          alreadyLooked.isComplete &&
          goesOn(job) &&
          // Another window can have brought what the preview lacked, and then a comparison says more.
          (yield* whyIncomparable(job)) !== null;
        if (isUnseen) {
          // An earlier branch's can still be there.
          if (!forPanel) yield* dropModel(job);
          return yield* job.set({
            ...withState(job.saved, { _tag: "ready-to-merge", ...found }),
            checked: { microversionId, features: now.features, ...found, ...copy, isUnseen: true },
          });
        }
      }
    }
    // A late Stop rechecks the branch for manual Merge. Keep the same mesh
    // (and model id) even if the panel's download finished before the click.
    const previous =
      saved.checked?.isUnseen &&
      earlier?.microversionId === microversionId &&
      (yield* Fiber.join(earlier.faces))
        ? earlier.faces
        : null;
    const readingShape =
      forPanel ??
      previous ??
      (yield* Effect.forkChild(
        picture && !sibling
          ? (same?.parts ?? parts).pipe(
              // Only a complete list at this exact version can replace Send's read.
              Effect.filterOrElse(
                (listed) => !same || listed?.identities != null,
                () => parts,
              ),
              Effect.map((listed) => ({
                modelId: picture.modelId,
                partIds: [...picture.partIds],
                identities: listed?.identities ?? null,
              })),
            )
          : saveShape(job, branchId, microversionId, now.features, parts, sibling && !!picture),
      ));
    const isForPlacesOnly =
      operations.length + variableChanges.length + partLooks.length === 0 &&
      saved.places?.parts.every(({ part }) => part._tag === "known") === true;
    // Nothing that is placed comes from that shape, and it stays at its version, so it is read meanwhile.
    const model = isForPlacesOnly ? null : yield* Fiber.join(readingShape);
    const modelId = model?.modelId ?? null;
    // Before the names, which change nothing about it but give it another version.
    const shape = yield* compareShape(job, model);
    if (readingRows && (saved.looks || saved.places)) yield* Fiber.join(readingRows);
    // First, because a copy on the assembly is called after its part.
    const named = yield* sendLooks(job, branchId, { microversionId, now, modelId });
    if (yield* mustStop(job)) return;
    if (saved.siblings?.length && named?.looks.missing.length)
      return yield* stopped("unexpected-result");
    const namedVersion = named?.microversionId ?? microversionId;
    const inserted = sibling
      ? null
      : yield* sendPlaces(job, branchId, {
          microversionId: namedVersion,
          now,
          modelId: named === null ? modelId : named.modelId,
        });
    const checkedVersion = inserted?.microversionId ?? namedVersion;
    // An equal shape has all the parts already. Otherwise a deletion by position could have taken another part.
    const looksForParts = shape?._tag !== "same" && deletesParts(batch.plan);
    // Any other feature can take a part away as well, such as a custom one that this computer can't run.
    const looksForFewer = shape?._tag === "not-compared" && !looksForParts;
    const needsLists = looksForParts || looksForFewer;
    // The assemblies need main's list as well, so it is read once for both.
    const inMain =
      lists === null && needsLists && checkedAgainst !== null
        ? yield* readParts(job, checkedAgainst, "10 seconds")
        : (lists?.inMain ?? null);
    // Only the selected tab is drawn here.
    const drawnHere =
      needsLists && !sibling
        ? (job.saved.drawn ?? (yield* drawnFor(job.threadId, batch.plan)))
        : null;
    // The list can be there without a shape. Mostly it is by now, and otherwise it gets no second long wait.
    const listed =
      model?.identities || !(drawnHere || looksForFewer)
        ? null
        : yield* parts.pipe(
            Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(null) }),
          );
    const branchParts = model?.identities ?? listed?.identities ?? null;
    const partLists = { inMain: inMain?.identities ?? null, onBranch: branchParts };
    const left = yield* lookForPartsLeft(job, branchParts);
    const fewer = looksForFewer
      ? yield* lookForFewerParts(job.threadId, batch.plan, drawnHere, partLists)
      : undefined;
    const comparedParts = looksForParts
      ? yield* lookForOtherParts(job.threadId, drawnHere, partLists)
      : (fewer ?? undefined);
    // Matching lists and shapes do not prove a handwritten query chose the intended part.
    const ownPartsGone =
      comparedParts ??
      (batch.plan.operations.some(
        (op) =>
          op._tag !== "delete-feature" &&
          deletionKind(saved.baseFeatures, op.feature) === "handwritten",
      )
        ? { names: [], uncheckedCount: null }
        : undefined);
    // Placing and naming parts give the branch another version, and take no part away. Somebody else could.
    const hasSameParts = checkedVersion === microversionId || isAllProven(job.saved);
    // After the shape, because a refusal can stop every later read, and the shape matters more.
    const assemblies: CadAssemblyCheck =
      operations.length + variableChanges.length === 0 && hasSameParts
        ? { lostParts: [], isComplete: true }
        : (alreadyLooked ??
          (yield* lookForLostParts(checkedVersion, {
            branchParts: hasSameParts ? branchParts : null,
            ...((lists || needsLists) && { mainParts: inMain?.identities ?? null }),
          })));
    // The user can look at it before they merge.
    const drawn = yield* Fiber.join(readingShape);
    const copy = yield* checkedCopy;
    const shownModel = named?.modelId ?? drawn?.modelId ?? null;
    const related = sibling ? [] : (saved.siblings ?? []);
    const checks = related.flatMap(({ checked }) => checked?.assemblies ?? []);
    const combined = {
      lostParts: [...assemblies.lostParts, ...checks.flatMap((check) => check.lostParts)],
      isComplete: assemblies.isComplete && checks.every((check) => check.isComplete),
    };
    const hasNews = combined.lostParts.length > 0 || !combined.isComplete;
    const gone = [ownPartsGone, ...related.map(({ checked }) => checked?.otherPartsGone)].filter(
      (one) => one !== undefined,
    );
    const found = {
      problems: [
        ...left,
        ...warnings.map((problem) => withPlace(problem, shape)),
        ...related.flatMap(({ checked, plan }) => {
          const part = batch.plan.otherParts?.find(
            ({ source }) => source.elementId === plan.source.elementId,
          );
          return (checked?.problems ?? []).map((problem) => ({
            ...problem,
            name: part ? part.name + " / " + problem.name : problem.name,
            // Its operation index belongs to a different feature list.
            operationIndex: null,
          }));
        }),
      ],
      ...(shape && { shape }),
      ...(hasNews && { assemblies: combined }),
      ...(gone.length > 0 && {
        otherPartsGone: {
          names: gone.flatMap(({ names }) => names),
          uncheckedCount: gone.reduce<number | null>(
            (sum, { uncheckedCount }) =>
              sum === null || uncheckedCount === null ? null : sum + uncheckedCount,
            0,
          ),
          ...(gone.every((one) => one.fewer) && { fewer: true as const }),
        },
      }),
      ...(alsoChanges && { alsoChanges }),
      ...(inserted && { placed: inserted.placed }),
      ...(named && { looks: named.looks }),
    };
    yield* job.set({
      ...(sibling ? job.saved : withState(job.saved, { _tag: "ready-to-merge", ...found })),
      checked: {
        microversionId: checkedVersion,
        features: now.features,
        ...(checkedVersion === now.microversionId && copy),
        ...found,
        ...(fewer === null && { arePartsUnchecked: true as const }),
        ...(inserted?.fingerprint && { fingerprint: inserted.fingerprint }),
        ...(!sibling && shownModel !== null && { modelId: shownModel }),
        ...(!sibling &&
          drawn?.identities &&
          (!picture || picture.listed) &&
          checkedVersion === microversionId &&
          shownModel === drawn.modelId && { partIds: drawn.partIds }),
      },
    });
  });

  /** What the branch started from. A new batch on an unchanged main knows that from its draft. */
  const findStart = Effect.fn("CadBatches.findStart")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { batch, baseFeatures } = job.saved;
    const isMainAsSynced = batch.checkedAgainst === batch.plan.source.microversionId;
    const planned = stepsOf(job.saved, baseFeatures);
    // A copy synced without ids cannot tell a missing pick from one it simply left out.
    const touched = new Set(
      planned.steps.flatMap((step) => {
        if (step._tag === "add") return [];
        return [step._tag === "update" ? step.to.featureId : step.featureId];
      }),
    );
    const isUnsure =
      // Features below main's bar cannot be edited, and our own moves would hide where it was.
      job.saved.isRolledToEnd !== true ||
      baseFeatures.some((one) => touched.has(one.featureId) && restsOnIds(one)) ||
      planned.unreadable.length > 0 ||
      (planned.hasMissingPick && lacksIds(baseFeatures));
    if (isMainAsSynced && !isUnsure) {
      yield* job.set({ ...job.saved, start: baseFeatures });
      return baseFeatures;
    }
    const now = yield* job.onshape.features(branchId).pipe(rejected("check"));
    // The batch was merged after all, late or by hand. Going on would add its features a second time.
    if (holdsCreatedFeature(job.saved, now.features)) {
      // The branch says so of main only as it was made. Someone can have put them into the branch alone.
      if (now.microversionId === batch.checkedAgainst) yield* job.noteInMain;
      yield* job.setState({
        _tag: "merged-unverified",
        mergedInto: null,
        microversionId: now.microversionId,
        unchecked: true,
        ...inDoubt(job.saved),
      });
      return null;
    }
    // Nothing has been sent yet, so any other version of the branch is someone else's edit.
    if (now.microversionId !== batch.checkedAgainst) return yield* stopped("branch-changed");
    if (!now.isRolledToEnd) return yield* stopped("rolled-back");
    yield* job.set({ ...job.saved, start: now.features, statuses: now.statuses });
    return now.features;
  });

  /**
   * The version of a branch that Weaver has not looked at since its last write, or null if it is not
   * exactly as Onshape's last answer left it. If it is, a request whose answer was lost never arrived, and
   * nobody has changed anything, in any tab. One that arrives even later is found by the check.
   */
  const findAsLeft = Effect.fn("CadBatches.findAsLeft")(function* (job: Job, wait: number) {
    const { branchWorkspaceId, checkedAgainst } = job.saved.batch;
    const { versionAfter: asLeft = checkedAgainst } = job.saved;
    if (branchWorkspaceId === null || asLeft === null) return null;
    yield* Effect.sleep(wait);
    const now = yield* job.onshape.microversion(branchWorkspaceId).pipe(rejected("check"));
    return now === asLeft ? now : null;
  });

  /** The tables the draft has values for, as they are in a workspace now, without those that are gone. */
  const readTables = ({ saved, onshape }: Job, workspaceId: OnshapeWorkspaceId) =>
    Effect.forEach(saved.tables?.base ?? [], (table) => onshape.readTable(workspaceId, table)).pipe(
      Effect.map((read) => read.filter((table) => table !== null)),
    );

  /**
   * Main's tables as the branch got them, before anything is written to it. The version is asked last, so
   * whatever somebody else did there in between shows.
   */
  const findTables = Effect.fn("CadBatches.findTables")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { tables } = job.saved;
    if (tables === undefined) return [];
    // An older version has saved tables that must not be written back. Reading them again says so.
    if (tables.start !== null && (tables.isSent || tables.start.every(hasAllExpressions)))
      return tables.start;
    const start = yield* readTables(job, branchId).pipe(rejected("check"));
    const now = yield* job.onshape.microversion(branchId).pipe(rejected("check"));
    if (now !== job.saved.batch.checkedAgainst) return yield* stopped("branch-changed");
    yield* job.set({ ...job.saved, tables: { ...tables, start } });
    return start;
  });

  /**
   * Writes the new values. Onshape does not say which version came of a write, so the history is asked
   * right after each: the write must be the last thing done there, and done to the version Weaver left.
   * Cut off before, the branch has a version that nobody expects, and applying starts over.
   */
  const sendTables = Effect.fn("CadBatches.sendTables")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { tables } = job.saved;
    if (tables === undefined || tables.isSent) return;
    const sent = { ...tables, isSent: true, isSending: false };
    const changed = changedTables(job.saved);
    // Main has them all already.
    if (changed.length === 0) return yield* job.set({ ...job.saved, tables: sent });
    // Values go first. A preview can be replacing its own previous table on this branch.
    let versionAfter = job.saved.versionAfter ?? job.saved.batch.checkedAgainst;
    for (const [index, table] of changed.entries()) {
      if (index > 0 && (yield* mustStop(job))) return;
      // The first was read just now, with its version. Somebody may have worked there since.
      if (index > 0) {
        const now = yield* job.onshape.readTable(branchId, table.before).pipe(rejected("check"));
        const isUntouched = now !== null && sameRows(now, table.before);
        const version = yield* readVersion(job, branchId);
        if (!isUntouched || version !== versionAfter) return yield* stopped("branch-changed");
        if (yield* mustStop(job)) return;
      }
      // First, so that it cannot go out a second time, whatever fails from here on.
      if (index === 0) {
        yield* job.set({ ...job.saved, tables: { ...tables, isSending: true } });
        // A reused branch can start here without creating a workspace.
        if (job.obsolete && (yield* obsoletePreview(job, "scheduled"))) return;
      }
      yield* job.onshape.writeTable(branchId, table.before.elementId, rowsToSend(table.after)).pipe(
        Effect.tapError((error) =>
          index > 0 || mayHaveLanded(error) ? Effect.void : job.set({ ...job.saved, tables }),
        ),
        rejected("variables"),
      );
      const since = versionAfter;
      const hasNews = (history: ReadonlyArray<{ readonly before: string | null }>) =>
        history.some(({ before }) => before === since);
      let { name } = table.before;
      const readNews = Effect.gen(function* () {
        const read = yield* job.onshape.history(branchId).pipe(rejected("check"));
        // It may have another name since the last sync.
        if (since !== null && read[0].before === since && read[0].tab !== name) {
          const tabs = yield* Effect.option(job.onshape.tabsAt(since));
          const tab = Option.getOrNull(tabs)?.find(({ id }) => id === table.before.elementId);
          name = tab?.name ?? name;
        }
        return read;
      });
      // While ours is not there yet, an entry for another tab is somebody else's.
      const [last, ...older] = yield* askAgain(
        readNews,
        (read) => !hasNews(read) || (read[0].before === since && read[0].tab !== name),
      );
      if (!hasNews([last, ...older])) return yield* stopped("not-confirmed");
      if (last.before !== since) return yield* stopped("branch-changed");
      versionAfter = last.microversionId;
      const next = lookedAt(wrote(job.saved, versionAfter), versionAfter);
      // Saved after each, because without the proof nobody could ever delete the branch of a check that ends here.
      yield* job.set({
        // Under another name nothing is proven, and everything is compared.
        ...(last.tab === name ? withProof(job.saved, next) : next),
        tables: index === changed.length - 1 ? sent : { ...tables, isSending: true },
      });
    }
  });

  /** Stops unless the branch's tables are main's with the draft's values. */
  const verifyTables = Effect.fn("CadBatches.verifyTables")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const { tables } = job.saved;
    if (tables === undefined) return [];
    const { start } = tables;
    const expected = withValues(start ?? [], valuesOf(job.saved));
    const isAsSent = (now: typeof expected) =>
      now.length === expected.length &&
      expected.every((table, index) => sameRows(table, now[index]!));
    // Each table can come late by itself.
    const isFromBefore = (now: typeof expected) =>
      !isAsSent(now) &&
      now.length === expected.length &&
      now.every(
        (table, index) =>
          sameRows(table, expected[index]!) ||
          (start?.[index] !== undefined && sameRows(table, start[index])) ||
          (tables.previous !== undefined && sameRows(table, tables.previous)),
      );
    const now = yield* untilConfirmed(
      readTables(job, branchId).pipe(rejected("check")),
      isFromBefore,
    );
    if (!isAsSent(now)) return yield* stopped("unexpected-result");
    return now;
  });

  /**
   * Whether main has all of the draft's values. `unclear` when Onshape does not show them now, whatever
   * the reason, because that must not keep the user from a Discard.
   */
  const hasValuesInMain = (job: Job): Effect.Effect<boolean | "unclear"> =>
    job.saved.tables === undefined
      ? Effect.succeed(true)
      : readTables(job, job.mainId).pipe(
          Effect.map((tables) => holdsValues(tables, valuesOf(job.saved))),
          Effect.catch((error) =>
            Effect.logWarning("Could not look at the values in main", { error }).pipe(
              Effect.as("unclear" as const),
            ),
          ),
        );

  /** Whether main's parts are called and look as they were sent. `unclear` as for the values. */
  const hasLooksInMain = Effect.fn("CadBatches.hasLooksInMain")(function* (
    job: Job,
    { microversionId }: Pick<BatchOnshape.BranchFeatures, "microversionId">,
    /** Onshape has answered the user's merge, and that had said which names would be left out. */
    isAnswered: boolean,
  ): Effect.fn.Return<boolean | "unclear"> {
    const { batch, checked, looks } = job.saved;
    if ((batch.plan.partLooks ?? []).length === 0) return true;
    // Before a check nobody knows which of them the branch has.
    const onBranch =
      checked === null ? looks?.earlier : { sent: looks?.sent ?? [], isAll: hasAllLooks(checked) };
    if (onBranch === undefined || !(onBranch.isAll || isAnswered)) return false;
    const { sent } = onBranch;
    if (sent.length === 0) return true;
    return yield* job.onshape.parts(microversionId, batch.plan.source.elementId).pipe(
      Effect.map((parts) => sent.every((look) => hasLook(parts, look))),
      Effect.catch((error) =>
        Effect.logWarning("Could not look at the parts' names in main", { error }).pipe(
          Effect.as("unclear" as const),
        ),
      ),
    );
  });

  /** The robot as it passed its check. Null when Onshape says anything else of that version by now. */
  const readChecked = Effect.fn("CadBatches.readChecked")(function* ({ onshape, saved }: Job) {
    const { checked, batch } = saved;
    const { placed } = batch.plan;
    if (checked === null || placed === undefined) return null;
    const robot = yield* onshape.robotAt(placed.on.elementId, checked.microversionId);
    return fingerprintOf(robot) === checked.fingerprint ? robot : null;
  });
  /** The version that the merge made. Without its answer, only an entry right after the main it was sent to is it. */
  const findMerged = Effect.fn("CadBatches.findMerged")(function* (job: Job) {
    const { mergedAs, mergeSentAt } = job.saved;
    if (mergedAs !== undefined || mergeSentAt === null) return mergedAs ?? null;
    const [last] = yield* job.onshape.history(job.mainId);
    if (last.before !== mergeSentAt) return null;
    yield* job.set({ ...job.saved, mergedAs: last.microversionId });
    return last.microversionId;
  });
  /** Whether the merge made main's robot the one that was checked, with what holds the new parts and all the rest. */
  const hasHoldsInMain = Effect.fn("CadBatches.hasHoldsInMain")(
    function* (job: Job) {
      const { placed } = job.saved.batch.plan;
      if (placed === undefined || !hasHolds(job.saved)) return true;
      const [mergedAs, checked] = [yield* findMerged(job), yield* readChecked(job)];
      if (mergedAs === null || checked === null) return false;
      return isSameRobot(checked, yield* job.onshape.robotAt(placed.on.elementId, mergedAs));
    },
    (effect) =>
      Effect.catchIf(
        effect,
        // That one is about saving here, which ends every kind of work.
        (error) => error._tag !== "CadRequestError",
        (error) =>
          Effect.logWarning("Could not look at what holds the new parts in main", { error }).pipe(
            Effect.as(false),
          ),
      ),
  );

  /** Which of this batch's copies main's assembly has. `unclear` as for the values. */
  const placedInMain = (job: Job): Effect.Effect<PlacedInMain> => {
    const { placed } = job.saved.batch.plan;
    const inserted = job.saved.places?.inserted ?? {};
    if (placed === undefined || Object.keys(inserted).length === 0)
      return Effect.succeed(presentIn({ pieces: [] }, inserted));
    return readRobot(job, placed.on, job.mainId).pipe(
      // Without the assembly, none of them is there.
      Effect.catchTags({ CadRequestError: () => Effect.succeed({ pieces: [] }) }),
      Effect.map((robot): PlacedInMain => presentIn(robot, inserted)),
      Effect.catch((error) =>
        Effect.logWarning("Could not look at the placed parts in main", { error }).pipe(
          Effect.as("unclear" as const),
        ),
      ),
    );
  };

  /** From wherever the saved batch stands to `ready-to-merge`, or a reason why not. */
  const applyBatch = Effect.fn("CadBatches.applyBatch")(function* (job: Job, wait: number) {
    // With more than one rollback bar a partially written branch cannot be resumed
    // from the selected tab's cursor. Retire it and replay the frozen document.
    if (job.saved.siblings?.length && job.saved.start !== null)
      yield* job.set(startedOver(job.saved));
    if ([job.saved.places, job.saved.looks, job.saved.tables].some((one) => one?.isSending))
      yield* job.set(startedOver(job.saved));
    if (job.saved.start !== null && job.saved.firstSeen === undefined) {
      const isAllSent = !hasStepsLeft(job.saved);
      // Then only the last move of the bar can still be on its way.
      const isSettled = isAllSent && !job.saved.movedRollbackBar;
      const asLeft = yield* findAsLeft(job, isSettled ? 0 : wait).pipe(
        Effect.catchIf(
          (error) =>
            !!job.saved.previewThread &&
            isStopped(error) &&
            error.failure._tag === "rejected" &&
            error.failure.status === 404,
          () => Effect.succeed(null),
        ),
      );
      if (asLeft === null) yield* job.set(startedOver(job.saved));
      else if (isAllSent) yield* job.set({ ...job.saved, firstSeen: asLeft });
    }
    // A lost merge of an earlier branch lands before main is read for the new one, or never.
    if (job.saved.start === null && job.saved.mergeSentAt !== null)
      yield* Effect.sleep(yield* lateFor(job.saved.mergeLostAt));
    if (job.saved.lostAt !== undefined) {
      const { lostAt: _, ...settled } = job.saved;
      yield* job.set(settled);
    }
    const isResumed = job.saved.start !== null;
    const isMadeEarlier = !isResumed && job.saved.batch.branchWorkspaceId !== null;
    const branchId = yield* ensureBranch(job);
    if (branchId === null || (job.obsolete && (yield* Deferred.isDone(job.obsolete)))) return;
    if (job.saved.previewThread !== undefined) {
      // If the branch was made during a Send, main could already contain its new features.
      // Stop before writing unless the check knows all their ids.
      const sent = yield* SubscriptionRef.get(yield* open(job.threadId));
      if (sent) {
        for (const { saved } of [job, ...otherJobs(job)]) {
          const tab = previousTab(sent, saved.batch.plan.source);
          if (tab && !sameJson(partFeatureIds(tab), saved.earlierFeatureIds ?? []))
            return yield* stopped("branch-changed");
        }
      }
    }
    // Nothing has been sent to it yet, so any other version is someone else's work, in whatever tab.
    if (isMadeEarlier) {
      const now = yield* job.onshape.microversion(branchId).pipe(rejected("check"));
      if (now !== job.saved.batch.checkedAgainst) return yield* stopped("branch-changed");
    }
    const start = job.saved.start ?? (yield* findStart(job, branchId));
    if (start === null) return;
    // Every time, because a crash may have come between saving the start and these verdicts.
    // Without a base, the draft holds nothing from main, so what is there is not this part's.
    if (job.saved.baseFeatures.length === 0 && start.length > 0) {
      const failure = { _tag: "target-not-empty", featureCount: start.length } as const;
      return yield* new BatchStopped({ failure });
    }
    const problems = addedBefore(job.saved, job.saved.batch.plan.operations, start);
    if (problems.length > 0) {
      return yield* new BatchStopped({ failure: { _tag: "rebuild-failed", problems } });
    }
    const { unreadable, hasMissingPick, ...planned } = stepsOf(job.saved, start);
    const siblings = otherJobs(job);
    for (const other of siblings) {
      const initial = yield* findStart(other, branchId);
      if (initial === null) return;
      if (other.saved.baseFeatures.length === 0 && initial.length > 0)
        return yield* new BatchStopped({
          failure: { _tag: "target-not-empty", featureCount: initial.length },
        });
      const repeated = addedBefore(other.saved, other.saved.batch.plan.operations, initial);
      if (repeated.length)
        return yield* new BatchStopped({
          failure: { _tag: "rebuild-failed", problems: problemsIn(other, repeated) },
        });
      const steps = stepsOf(other.saved, initial);
      if (steps.conflicts.length)
        return yield* job.setState({
          _tag: "conflicted",
          conflicts: steps.conflicts.map((conflict) => ({
            ...conflict,
            name: other.otherPart ? other.otherPart + " / " + conflict.name : conflict.name,
          })),
        });
      if (steps.hasMissingPick) return yield* stopped("pick-missing");
      if (steps.unreadable.length) return yield* stopped("picks-unreadable");
    }
    const startTables = yield* findTables(job, branchId);
    if (!(yield* findRobot(job, branchId))) return;
    if (job.saved.undoSizeSend) {
      const check = (yield* readChecks()).get(job.saved.undoSizeSend);
      if (
        !check?.features?.length ||
        check.threadId !== job.threadId ||
        check.accountId !== job.saved.accountId ||
        !isSamePart(check.source, job.saved.batch.plan.source) ||
        startTables.length !== 1 ||
        !sameJson(SizeChecks.inverse(check), valuesOf(job.saved))
      )
        return yield* stopped("branch-changed");
      const conflicts = SizeChecks.undoConflicts(check, startTables[0]!);
      if (conflicts.length) return yield* job.setState({ _tag: "conflicted", conflicts });
    }
    const conflicts = [
      ...findValueConflicts({
        base: job.saved.tables?.base ?? [],
        main: startTables,
        changes: valuesOf(job.saved),
      }),
      ...planned.conflicts,
    ];
    if (conflicts.length > 0) return yield* job.setState({ _tag: "conflicted", conflicts });
    if (hasMissingPick) return yield* stopped("pick-missing");
    if (unreadable.length > 0) {
      // Steps are only on the branch when an older version of Weaver accepted this list.
      const isOnBranch = job.saved.landedSteps > 0;
      yield* job.set(isOnBranch ? startedOver(job.saved) : { ...job.saved, start: null });
      return yield* stopped("picks-unreadable");
    }

    const isAllSent = !hasStepsLeft(job.saved);
    // First, because Onshape refuses a feature that needs a variable it does not know.
    if (yield* obsoletePreview(job)) return;
    if (sizeClick(job.saved) || (job.saved.previewThread && job.saved.tables))
      yield* timed("writeMs", sendTables(job, branchId));
    else yield* sendTables(job, branchId);
    if (isResumed && isAllSent && !job.saved.previewThread) {
      yield* job.setState({ _tag: "checking" });
      const read = yield* readBranch(job, branchId);
      if (read.now.isRolledToEnd) return yield* checkBranch(job, branchId, start, read);
      const { foreign, isAllOurs } = yield* askHistory(job, branchId, read.now);
      const lost = lostIn(job.saved, start, read.now.features);
      yield* verifyBranch(job, start, read.now, lost, isAllOurs);
      if (foreign !== null) return yield* foreign;
      if (!job.saved.movedRollbackBar) return yield* stopped("rolled-back");
      if (hasOtherWork(job.saved, read.microversionId)) return yield* stopped("branch-changed");
      // Before the move, because its answer may get lost, and then its version would look like someone's.
      const { firstSeen, ...unseen } = job.saved;
      yield* job.set(unseen);
      const { version } = yield* job.onshape
        .moveRollbackBar(branchId, read.now.features.length)
        .pipe(
          Effect.tapError((error) =>
            mayHaveLanded(error) || firstSeen === undefined
              ? Effect.void
              : job.set({ ...job.saved, firstSeen }),
          ),
          rejected("check"),
        );
      // Someone may have worked in another tab while nothing went on, and this version would hide it.
      const isAsLeft = read.microversionId === job.saved.versionAfter;
      yield* job.record(job.saved.landedSteps, isAsLeft ? version : null, { _tag: "bar-moved" });
    } else {
      yield* sendSteps(job, branchId, start);
      let sent = job.saved.batch.plan.operations.length;
      for (const other of siblings) {
        yield* sendSteps(other, branchId, other.saved.start!, sent);
        sent += other.saved.batch.plan.operations.length;
      }
    }
    if (job.obsolete && (yield* Deferred.isDone(job.obsolete))) return;
    // Rebuild checks see all writes, including later tabs and shared values. The primary
    // check is last so only its model and the complete decision reach the panel.
    for (const other of siblings) {
      yield* checkBranch(other, branchId, other.saved.start!, null, true);
      if (yield* mustStop(job)) return;
    }
    yield* checkBranch(job, branchId, start, null);
  });

  /** Whether the draft may be replaced by main, because main holds everything in it. */
  /**
   * Names of what somebody saved to main after the last look and the merge changed again: Onshape merges into main
   * as it is by then, and overwrites without a word. Compared at three versions that no later edit can change. Never
   * says that nothing is lost, because names, colors and the order of features are not looked at.
   */
  const findOverwritten = Effect.fn("CadBatches.findOverwritten")(
    function* (job: Job, main: BatchOnshape.BranchFeatures, mergedInto: OnshapeMicroversionId) {
      const { start, batch, mergedAs } = job.saved;
      const { checkedAgainst, plan } = batch;
      if (start === null || checkedAgainst === null || mergedAs === undefined) return [];
      const { featuresAt, tabsAt } = job.onshape;
      const theirs = yield* featuresAt(mergedInto);
      const after = main.microversionId === mergedAs ? main.features : yield* featuresAt(mergedAs);
      const features = overwrittenIn(after, { start, theirs }).map(shownName);
      // The merge leaves a tab as they left it, unless this send wrote to it too.
      const written = new Set<OnshapeElementId>([
        ...(job.saved.siblings ?? []).map(({ plan }) => plan.source.elementId),
        ...changedTables(job.saved).map(({ before }) => before.elementId),
        ...(plan.placed === undefined ? [] : [plan.placed.on.elementId]),
      ]);
      if (written.size === 0) return features;
      const [checked, saved, merged] = yield* Effect.all(
        [tabsAt(checkedAgainst), tabsAt(mergedInto), tabsAt(mergedAs)],
        { concurrency: 3 },
      );
      const tabs = checked.flatMap(({ id, name, microversionId }) => {
        const theirs = saved.find((tab) => tab.id === id);
        const after = merged.find((tab) => tab.id === id);
        const isTheirs = theirs?.microversionId !== microversionId;
        const isOverwritten = isTheirs && theirs?.microversionId !== after?.microversionId;
        // By the name that they see in that entry of the history.
        return written.has(id) && isOverwritten ? (theirs?.name ?? name) : [];
      });
      return [...features, ...tabs];
    },
    Effect.timeout("30 seconds"),
    Effect.catch((error) =>
      Effect.logWarning("Could not read what a CAD merge has overwritten", { error }).pipe(
        Effect.as([]),
      ),
    ),
  );

  /** Every tab must show its own checked result at the very same document version.
   * Missing proof keeps all the drafts, even after a successful merge reply. */
  const readSiblings = Effect.fn("CadBatches.readSiblings")(function* (
    job: Job,
    version: OnshapeMicroversionId,
  ) {
    const seen: Array<{ tab: Job; main: BatchOnshape.BranchFeatures }> = [];
    for (const tab of otherJobs(job)) {
      const main = yield* tab.onshape.features(job.mainId).pipe(BatchOnshape.refusedMeansBlocked);
      if (
        main.microversionId !== version ||
        !main.isRolledToEnd ||
        !isAllInMain(tab.saved, main.features) ||
        isShownIn(tab.saved, main.features) !== true ||
        (yield* hasLooksInMain(tab, main, true)) !== true
      )
        return null;
      seen.push({ tab, main });
    }
    return seen;
  });

  const finishMerge = Effect.fn("CadBatches.finishMerge")(function* (
    job: Job,
    main: BatchOnshape.BranchFeatures,
    result: {
      readonly mergedInto: OnshapeMicroversionId | null;
      readonly microversionId: OnshapeMicroversionId;
      readonly unchecked: boolean;
      readonly overwritten?: ReadonlyArray<string>;
    },
  ) {
    const { mergedInto } = result;
    const hasMoved = mergedInto !== null && mergedInto !== job.saved.batch.checkedAgainst;
    const overwritten =
      result.overwritten ?? (hasMoved ? yield* findOverwritten(job, main, mergedInto) : []);
    const merged = {
      mergedInto,
      ...(overwritten.length > 0 && { overwritten }),
      microversionId: main.microversionId,
      unchecked: result.unchecked || main.microversionId !== result.microversionId,
    };
    const { placed, source } = job.saved.batch.plan;
    const modelId = job.saved.checked?.modelId;
    // Before anything below has the assembly read again. Main can have somebody else's change by now.
    if (modelId !== undefined && job.saved.mergedAs === main.microversionId)
      yield* placedSends.expectShape({
        threadId: job.threadId,
        tab: { ...source, microversionId: main.microversionId },
        modelId,
      });
    // First, because those that are there leave the list, whatever else is missing. They would be sent again.
    const inMain = placed === undefined ? null : yield* placedInMain(job);
    if (placed !== undefined && inMain !== null && inMain !== "unclear" && inMain.size > 0)
      yield* placedSends.settle({
        threadId: job.threadId,
        on: placed.on,
        sent: [...inMain.values()],
      });
    if (!main.isRolledToEnd) {
      yield* job.setState({ _tag: "merged-unverified", ...merged, ...inDoubt(job.saved) });
      return false;
    }
    // What Onshape does not show may still be missing.
    // Also when somebody may have renamed one since: main takes the draft's place, and nobody else has them.
    const hasLooks = yield* hasLooksInMain(job, main, result.mergedInto !== null);
    /** None from before the merge. */
    const readMainVersion = askAgain(
      job.onshape.microversion(job.mainId).pipe(BatchOnshape.refusedMeansBlocked),
      (now) => now === mergedInto && now !== main.microversionId,
    );
    // Main as the merge left it has them, or does not show them yet. Once it has moved on, somebody took them back.
    const lookAtValues = Effect.gen(function* () {
      const isThere = yield* hasValuesInMain(job);
      if (isThere !== false || merged.unchecked) return { isThere, isLate: false };
      return { isThere, isLate: (yield* readMainVersion) === main.microversionId };
    });
    const { isThere: hasValues } = yield* askAgain(lookAtValues, ({ isLate }) => isLate);
    if (hasValues !== true || hasLooks !== true) {
      const looks = hasLooks === true ? {} : looksInDoubt(job.saved);
      const lacks = { ...looks, ...holdsInDoubt(job.saved) };
      yield* job.setState({ _tag: "merged-unverified", ...merged, ...lacks });
      return false;
    }
    if (placed !== undefined && inMain !== null) {
      const isMissing =
        inMain === "unclear" ||
        inMain.size === 0 ||
        // Somebody may have removed one since. Right after the merge that cannot be.
        (!merged.unchecked && inMain.size < placed.count);
      if (isMissing) {
        yield* job.setState({
          _tag: "merged-unverified",
          ...merged,
          ...holdsInDoubt(job.saved),
        });
        return false;
      }
      // At the version that the merge made, whatever others did since.
      if (!(yield* hasHoldsInMain(job))) {
        yield* job.setState({ _tag: "merged-unverified", ...merged, lacksHolds: true });
        return false;
      }
    }
    // Otherwise the tables may be of another version than the features.
    if (job.saved.tables !== undefined && !merged.unchecked)
      merged.unchecked = (yield* readMainVersion) !== main.microversionId;
    const others = yield* readSiblings(job, main.microversionId);
    if (others === null) {
      yield* job.setState({ _tag: "merged-unverified", ...merged, ...inDoubt(job.saved) });
      return false;
    }
    const first = yield* findProblems(job, job.mainId, main);
    const problems = [...first.problems];
    let isBlocked = first.isBlocked;
    for (const { tab, main } of others) {
      const result = yield* findProblems(tab, job.mainId, main);
      problems.push(...problemsIn(tab, result.problems));
      isBlocked ||= result.isBlocked;
    }
    // After an answered merge main has them, whether its list shows it or not. Otherwise someone may have
    // changed them back since.
    const hasReferences = !merged.unchecked || isShownIn(job.saved, main.features) === true;
    const mayRefresh = !isBlocked && hasReferences && isAllInMain(job.saved, main.features);
    if (problems.some(blocks)) {
      yield* job.setState({ _tag: "merged-broken", ...merged, problems });
    } else {
      yield* job.set({
        ...withState(job.saved, { _tag: "merged", ...merged }),
        ...(mayRefresh && !merged.unchecked && { finishingAt: merged.microversionId }),
      });
    }
    // Else it can be looked at until `afterMerge` has brought main's.
    if (!mayRefresh) yield* dropShape(job);
    return mayRefresh;
  });

  /** With `onlyUnchanged`, leaves branches that no longer have the version kept for them. */
  const removeBranches = Effect.fn("CadBatches.removeBranches")(function* (
    job: Job,
    {
      onlyUnchanged,
      preview,
    }: {
      readonly onlyUnchanged: boolean;
      readonly preview?: { readonly microversionId: OnshapeMicroversionId };
    },
  ) {
    for (const { workspaceId, microversionId, isProven } of branchesOf(job.saved)) {
      if (onlyUnchanged) {
        // Others can have worked there, and the user has only agreed to the branch that was merged.
        // An older version did not note it, and that is no proof.
        if (isProven !== true || workspaceId === job.mainId) continue;
        // An abandoned preview may have passed its own check before the
        // full Send check failed. Match only its proven last write.
        const expected =
          preview &&
          workspaceId === job.saved.batch.branchWorkspaceId &&
          isAllProven(job.saved) &&
          job.saved.versionAfter === preview.microversionId
            ? preview.microversionId
            : microversionId;
        const now = yield* job.onshape.microversion(workspaceId).pipe(
          Effect.catchIf(
            (error) => BatchOnshape.isRejected(error) && error.status === 404,
            // Already gone, which deleting it confirms.
            () => Effect.succeed(expected),
          ),
        );
        if (now !== expected) continue;
      }
      yield* job.onshape.deleteBranch(workspaceId);
      const { saved } = job;
      const { branchWorkspaceId } = saved.batch;
      yield* job.set({
        ...saved,
        retiredBranches: saved.retiredBranches.filter((one) => one.workspaceId !== workspaceId),
        batch: {
          ...saved.batch,
          branchWorkspaceId: branchWorkspaceId === workspaceId ? null : branchWorkspaceId,
        },
      });
    }
  });

  /** The batch the client means, or `batch-changed` if another has taken its place. */
  const jobOf = Effect.fn("CadBatches.jobOf")(function* ({ threadId, batchId }: CadBatchInput) {
    const ref = yield* open(threadId);
    const saved = yield* SubscriptionRef.get(ref);
    if (saved === null || saved.batch.batchId !== batchId) {
      return yield* requestError("batch-changed");
    }
    return jobFor(threadId, ref, saved);
  });

  const clearQueue = ({ threadId, batchId }: CadBatchInput) =>
    Effect.suspend(() => {
      const closed = takingNext.delete(batchId);
      const ref = refs.get(threadId);
      if (!ref) return Effect.void;
      return SubscriptionRef.update(ref, (saved) => {
        if (!saved || saved.batch.batchId !== batchId || (!closed && !saved.queued)) return saved;
        const { queued: _, ...rest } = saved;
        return rest;
      });
    });

  type Receipt = Pick<Sent, "merged" | "sizeFeatures">;
  const sentDraft = (
    saved: SavedBatch,
    merged?: CheckedMerge,
    sizeFeatures?: Sent["sizeFeatures"],
    onRebased?: Sent["onRebased"],
  ): Sent | undefined =>
    saved.historySince === undefined
      ? undefined
      : {
          // Take back sends an inverse on Main. It was never an edit to
          // the draft, so its absence there must not count as a later Undo.
          plan: saved.undoSizeSend
            ? { ...saved.batch.plan, variableChanges: [] }
            : saved.batch.plan,
          ...(merged && { merged }),
          ...(saved.sizeBranch &&
            saved.mergedAs &&
            needsFinishing(saved) && {
              readBackSizesAt: saved.mergedAs,
              ...(sizeFeatures && { sizeFeatures }),
            }),
          ...(saved.siblings && {
            siblings: saved.siblings.map(({ plan, workingFeatures, featureIds, historySince }) => ({
              plan,
              workingFeatures,
              featureIds,
              historySince: historySince ?? -1,
            })),
          }),
          featureIds: saved.batch.featureIds,
          workingFeatures: saved.workingFeatures,
          historySince: saved.historySince,
          accountId: saved.accountId,
          apiVersion: saved.apiVersion,
          ...(onRebased && { onRebased }),
        };

  /**
   * Brings the merged result into the local copy, keeping any newer edits to the same part,
   * and into the robot it is on in any case. Then removes the branches. Runs only when main holds the whole
   * draft; otherwise both stay for the user to decide.
   */
  const afterMerge = Effect.fn("CadBatches.afterMerge")(
    function* (input: CadBatchInput & Receipt) {
      const job = yield* jobOf(input);
      const { plan, state } = job.saved.batch;
      if (!isMerged(state)) return;
      const { threadId } = input;
      const { microversionId } = state;
      const source = { ...plan.source, microversionId };
      const { checked, tables } = job.saved;
      if (state._tag === "merged" && !state.unchecked && checked) {
        for (const check of (yield* readChecks()).values()) {
          if (
            check.threadId === threadId &&
            check.accountId === job.saved.accountId &&
            isSameWorkspace(source, check.source)
          )
            yield* sizes
              .repaired(check, microversionId)
              .pipe(logOnly("Could not check whether a later Send repaired a feature"));
        }
      }
      let merged = input.merged;
      const drawing = panelDrawings.get(input.batchId);
      const pendingModel =
        merged && !merged.modelId && drawing && drawing.microversionId === checked?.microversionId
          ? Fiber.await(drawing.faces).pipe(
              Effect.map((read) =>
                read._tag === "Success" ? (read.value?.modelId ?? null) : null,
              ),
            )
          : null;
      // Placing parts already starts the assembly refresh in finishMerge.
      if (plan.placed === undefined)
        yield* together.followMerge({
          threadId,
          source,
          isPartNext: true,
          ...(merged &&
            checked && {
              checked: {
                base: plan.source,
                microversionId: checked.microversionId,
                draftRevision: plan.draftRevision,
                ...(merged.modelId && { modelId: merged.modelId }),
                ...(pendingModel && { pendingModel }),
                variableStudios: merged.variableStudios,
                // A studio that doesn't read this table could still derive
                // a part from one that does. Require a positive feature check.
                unaffected:
                  merged.tabs.length === 1 &&
                  !plan.operations.length &&
                  changedTables(job.saved).length > 0
                    ? (tables?.checked.flatMap(({ tab, isUnaffected, isRolledBack }) =>
                        isUnaffected && !isRolledBack ? [tab] : [],
                      ) ?? [])
                    : [],
              },
            }),
        });
      // The checked lists already give the next edit its base. Only the
      // matching copy can take over the panel download and its cleanup.
      let claimed = false;
      if (merged && pendingModel) {
        merged = {
          ...merged,
          takeModel: () => {
            claimed = true;
            const done = adoptingBase(threadId, input.batchId);
            return {
              ready: pendingModel,
              release: dropModel(job).pipe(Effect.ensuring(Effect.sync(done))),
            };
          },
        };
      }
      let revisionAt: ((before: number) => number) | undefined;
      const sent = sentDraft(job.saved, merged, input.sizeFeatures, (map) => {
        revisionAt = map;
      });
      const sync = together
        .syncPart({
          threadId,
          discardRevision: plan.draftRevision,
          ...(sent && { sent }),
          // Only this main was seen to hold the draft. Someone may have restored an older one since.
          expectedMicroversionId: microversionId,
        })
        .pipe(
          Effect.tapError(() => together.followMerge({ threadId, source })),
          // Then the draft stays. Anything else also keeps the branches.
          Effect.catchIf(
            (error) =>
              error._tag === "CadRequestError" &&
              (error.reason === "draft-changed" || error.reason === "not-in-onshape"),
            (error) => Effect.logWarning("Did not refresh the CAD draft after a merge", { error }),
          ),
        );
      yield* sync.pipe(
        Effect.ensuring(Effect.suspend(() => (claimed ? Effect.void : dropShape(job)))),
      );
      if (state._tag === "merged" && !state.unchecked) {
        yield* removeBranches(job, { onlyUnchanged: true });
        takingNext.delete(input.batchId);
        const { queued } = (yield* jobOf(input)).saved;
        if (queued && sent && revisionAt) {
          const revision = revisionAt(queued.selected.revision);
          const mains = yield* mirror.readDocument({ threadId });
          const frozen = [queued.selected, ...queued.others];
          const mainOf = (tab: CadDraft) =>
            mains.find(
              (one) =>
                one.manifest?.source.elementId === tab.manifest?.source.elementId &&
                (one.placementSince ?? one.historySince) ===
                  (tab.placementSince ?? tab.historySince),
            );
          // Only an untouched tab can disappear on a switch. Every shared undo still
          // needs a surviving tab from the click that can carry it onto main.
          const retained = frozen.filter(mainOf);
          const tables = new Set(
            retained.flatMap((tab) => tab.variableStudios.map((t) => t.elementId)),
          );
          if (sent.plan.variableChanges?.some((row) => !tables.has(row.elementId)))
            return yield* requestError("draft-changed");
          for (const tab of frozen) {
            if (retained.includes(tab)) continue;
            const click = sentForTab(sent, tab);
            if (
              !click ||
              click.plan.operations.length ||
              click.plan.partLooks?.length ||
              tab.variableChanges.length ||
              tab.partLooks?.length ||
              isEdited(tab.baseFeatures, tab.workingFeatures)
            )
              return yield* requestError("draft-changed");
          }
          const rebase = Effect.fnUntraced(function* (tab: CadDraft) {
            const click = sentForTab(sent, tab);
            const main = mainOf(tab);
            const manifest = main?.manifest;
            if (
              !click ||
              !main ||
              !manifest ||
              !sameJson(manifest.source, { ...click.plan.source, microversionId }) ||
              manifest.accountId !== sent.accountId ||
              manifest.apiVersion !== sent.apiVersion ||
              main.workingFilesProblem !== null ||
              (main.placementSince ?? main.historySince) !== click.historySince
            )
              return yield* requestError("draft-changed");
            const edits = yield* afterSend(click, tab, { ...main, source: manifest.source })(tab);
            return { ...main, ...edits, partLooks: edits.partLooks ?? [], revision };
          });
          const [selected, ...others] = yield* Effect.forEach(retained, rebase);
          if (!selected) return;
          yield* applyNow({ threadId, revision, mergesWhenClean: true }, { selected, others });
        }
      }
    },
    (effect, input) =>
      actions.withLock(input.threadId, effect.pipe(Effect.ensuring(clearQueue(input)))),
    // The merge itself is done and saved. What is left over, the user can sync or discard.
    (effect) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("Did not finish cleaning up after a CAD merge", { error }),
      ),
  );

  /** What goes on by itself after a merge, for the clients. Only in memory, so a restart ends it. */
  const finishing = yield* SubscriptionRef.make<
    ReadonlyMap<ThreadId, { readonly step: NonNullable<CadBatch["finishing"]> }>
  >(new Map());
  const beginFinishing = (threadId: ThreadId, step: NonNullable<CadBatch["finishing"]>) => {
    const mine = { step };
    return SubscriptionRef.update(finishing, (all) => new Map(all).set(threadId, mine)).pipe(
      Effect.as({
        /** Unless another step has begun meanwhile, so that there is no gap between two. */
        end: SubscriptionRef.update(finishing, (all) =>
          all.get(threadId) === mine ? new Map([...all].filter(([id]) => id !== threadId)) : all,
        ),
      }),
    );
  };
  const whileFinishing = <A, E, R>(
    threadId: ThreadId,
    step: NonNullable<CadBatch["finishing"]>,
    work: Effect.Effect<A, E, R>,
  ) => Effect.flatMap(beginFinishing(threadId, step), ({ end }) => work.pipe(Effect.ensuring(end)));
  // Wait outside the action lock. A stopped download still needs this
  // receipt on the next start, even after the branch is gone.
  const finishDrawing = Effect.fnUntraced(function* (input: CadBatchInput) {
    const { threadId, batchId } = input;
    const ref = yield* open(threadId);
    const saved = yield* SubscriptionRef.get(ref);
    if (!saved?.finishingAt || saved.batch.batchId !== batchId || branchesOf(saved).length) return;
    if (saved.sizeBranch) {
      const source = { ...saved.batch.plan.source, microversionId: saved.finishingAt };
      const reading = yield* mirror.resumeShape({
        threadId,
        source,
        accountId: saved.accountId,
        onlyPending: true,
      });
      if (reading) {
        yield* Fiber.await(reading);
        // A failed download also finishes the fiber. Keep this receipt for restart.
        if ((yield* models.shapesOf(threadId, source)).referencePending) return;
      }
    }
    yield* waitForBase(threadId);
    const status = Option.getOrNull(
      yield* together.robotStatus({ threadId }).pipe(
        Stream.filter((now) => !now?.isLoading || now.ref.microversionId !== saved.finishingAt),
        Stream.runHead,
      ),
    );
    if (
      status &&
      isSameWorkspace(status.ref, saved.batch.plan.source) &&
      // A failed list read leaves the robot on the old base. A failed
      // shape read can leave it on the new version with missing parts.
      ((status.isOlderThanPart &&
        status.ref.microversionId === saved.batch.plan.source.microversionId) ||
        (status.ref.microversionId === saved.finishingAt &&
          (status.shapes.includes("waiting") ||
            status.robot?.isUnconfirmed ||
            status.isDrawingBroken)))
    )
      return;
    yield* actions.withLock(
      threadId,
      Effect.gen(function* () {
        // A late size report may have added details to this same receipt.
        const current = yield* SubscriptionRef.get(ref);
        if (current?.batch !== saved.batch || current.finishingAt !== saved.finishingAt) return;
        const { finishingAt: _, ...done } = current;
        yield* jobFor(threadId, ref, current).set(done);
      }),
    );
  });

  const updateAfterMerge = (input: CadBatchInput, receipt: true | Receipt) =>
    afterMerge(receipt === true ? input : { ...input, ...receipt }).pipe(
      Effect.andThen(together.settled({ threadId: input.threadId })),
      Effect.tap(() =>
        inBackground(finishDrawing(input).pipe(logOnly("Could not mark a CAD refresh complete"))),
      ),
    );

  // The receipt identifies both parents. If either changed, or a later change
  // has already reached Main, keep the ordinary verification and conflict path.
  const checkedMerge = (
    job: Job,
    microversionId: OnshapeMicroversionId,
    mainAt: string,
  ): CheckedMerge | null => {
    const { batch, checked } = job.saved;
    if (
      !checked?.variableStudios ||
      batch.checkedAgainst !== batch.plan.source.microversionId ||
      job.saved.historySince === undefined ||
      !isAllProven(job.saved) ||
      job.saved.places ||
      job.saved.looks
    )
      return null;
    const tabs: CheckedMerge["tabs"][number][] = [];
    for (const tab of [job, ...otherJobs(job)]) {
      const {
        checked: list,
        batch: { plan },
      } = tab.saved;
      if (
        !list?.details ||
        list.microversionId !== checked.microversionId ||
        plan.source.microversionId !== batch.checkedAgainst ||
        !isAllInMain(tab.saved, list.features)
      )
        return null;
      tabs.push({
        elementId: plan.source.elementId,
        features: list.features,
        ...list.details,
        ...(list.variableTables && { variableTables: list.variableTables }),
      });
    }
    return {
      batchId: batch.batchId,
      microversionId,
      mainAt,
      ...(checked.modelId && { modelId: checked.modelId }),
      variableStudios: checked.variableStudios,
      tabs,
    };
  };

  const reportSizeTabs: Parameters<typeof sizes.start>[1] = (check, sizeTabs) =>
    actions.withLock(
      check.threadId,
      Effect.gen(function* () {
        const ref = yield* open(check.threadId);
        const current = yield* SubscriptionRef.get(ref);
        if (
          !current?.sizeBranch ||
          current.accountId !== check.accountId ||
          current.batch.batchId !== check.batchId ||
          current.batch.state._tag !== "merged" ||
          current.batch.state.microversionId !== check.merged
        )
          return;
        yield* jobFor(check.threadId, ref, current).set({ ...current, sizeTabs });
      }),
    );

  // No feature or shape request until the merge parents, Main rows and tip agree.
  const confirmSizes = Effect.fn("CadBatches.confirmSizes")(function* (
    job: Job,
    version: OnshapeMicroversionId,
  ) {
    const { batch, statuses, accountId, tables } = job.saved;
    const { source, variableChanges } = batch.plan;
    const before = tables?.start?.[0];
    if (!before || !variableChanges || batch.checkedAgainst !== source.microversionId) return false;
    const rows = yield* timed("mainRowsMs", verifyTables(job, job.mainId));
    const tip = yield* timed(
      "mainTipMs",
      untilConfirmed(
        job.onshape.microversion(job.mainId).pipe(BatchOnshape.refusedMeansBlocked),
        (now) => now === batch.checkedAgainst,
      ),
    );
    if (tip !== version || rows.length !== 1) return false;
    const check = {
      threadId: job.threadId,
      batchId: batch.batchId,
      accountId,
      source,
      merged: version,
      statuses,
      before: { ...before, ...(tables.base[0]?.usedBy && { usedBy: tables.base[0].usedBy }) },
      changes: variableChanges,
    };
    yield* sizes.save(check).pipe(Effect.catch(storageFailed));
    yield* job.set({
      ...withState(job.saved, {
        _tag: "merged",
        mergedInto: source.microversionId,
        microversionId: version,
        unchecked: false,
      }),
      finishingAt: version,
    });
    const sizeFeatures = yield* sizes.start(check, reportSizeTabs);
    return sizeFeatures ? { sizeFeatures } : true;
  });

  const sendMerge = Effect.fn("CadBatches.sendMerge")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
  ) {
    const merge = job.onshape.merge(branchId).pipe(rejected("merge"));
    const { mergedFrom, mergedInto, microversionId } = yield* job.saved.sizeBranch
      ? timed("mergeMs", merge)
      : merge;
    const { batch, checked } = job.saved;
    const result = {
      mergedInto,
      microversionId,
      unchecked:
        mergedInto !== batch.checkedAgainst ||
        mergedFrom !== (checked?.microversionId ?? job.saved.sizeBranch),
    };
    yield* job.noteInMain;
    const unverified = { _tag: "merged-unverified", ...result, ...inDoubt(job.saved) } as const;
    yield* job.set({ ...withState(job.saved, unverified), mergedAs: microversionId });
    if (job.saved.sizeBranch && !result.unchecked) {
      const receipt = yield* confirmSizes(job, microversionId);
      if (receipt) return receipt;
    }
    const copy = result.unchecked
      ? null
      : checkedMerge(job, microversionId, DateTime.formatIso(yield* DateTime.now));
    if (
      copy &&
      (yield* job.onshape.microversion(job.mainId).pipe(BatchOnshape.refusedMeansBlocked)) ===
        microversionId
    ) {
      yield* job.set({
        ...withState(job.saved, { _tag: "merged", ...result }),
        finishingAt: microversionId,
      });
      return { merged: copy };
    }
    const main = yield* askAgain(
      job.onshape.features(job.mainId).pipe(BatchOnshape.refusedMeansBlocked),
      (now) => now.microversionId === mergedInto && mergedInto !== microversionId,
    );
    return yield* finishMerge(job, main, result);
  });

  /** Clients are told that main may hold an earlier merge, also after a restart or on a new branch. */
  const rememberDoubt = (job: Job) =>
    job.saved.batch.mayBeInMain === true
      ? Effect.void
      : job.set({ ...job.saved, batch: { ...job.saved.batch, mayBeInMain: true } });

  /**
   * Reads main to learn what became of a merge. Never sends one. `isUnknown` when there is no proof
   * either way, because main has changed since.
   */
  const settleMerge = Effect.fn("CadBatches.settleMerge")(function* (job: Job) {
    const { batch, checked, mergeSentAt } = job.saved;
    const { state } = batch;
    if (state._tag === "merged-unverified") {
      if (job.saved.sizeBranch && !state.unchecked) {
        const receipt = yield* confirmSizes(job, state.microversionId).pipe(
          Effect.catchIf(isStopped, () =>
            job.onshape
              .microversion(job.mainId)
              .pipe(
                Effect.flatMap((tip) =>
                  tip !== state.microversionId && tip !== state.mergedInto
                    ? Effect.succeed(false)
                    : Effect.fail(new OnshapeUnavailableError({ maybeSent: true })),
                ),
              ),
          ),
        );
        if (receipt) return { mayRefresh: receipt, isUnknown: false };
      }
      const main = yield* job.onshape.features(job.mainId);
      if (holdsCreatedFeature(job.saved, main.features)) yield* job.noteInMain;
      return { mayRefresh: yield* finishMerge(job, main, state), isUnknown: false };
    }
    // An unchanged main holds no merge, and that costs no feature list to find out.
    const now = yield* job.onshape.microversion(job.mainId);
    // Until a new branch has been read, `checkedAgainst` may be the very main that holds the merge.
    const hasMoved = job.saved.start === null || now !== (mergeSentAt ?? batch.checkedAgainst);
    // Saved first, because reading the list may fail. A merge that is found to have landed hides it.
    if (mergeSentAt !== null && now !== mergeSentAt) yield* rememberDoubt(job);
    if (hasMoved) {
      const main = yield* job.onshape.features(job.mainId);
      if (holdsCreatedFeature(job.saved, main.features)) yield* job.noteInMain;
      const [values, looks] = [
        yield* hasValuesInMain(job),
        yield* hasLooksInMain(job, main, false),
      ];
      const hasValues = values === true ? looks : looks === false ? false : values;
      const placed = yield* placedInMain(job);
      // Main may have had the features and the values one after the other, and never together.
      const isOneVersion =
        job.saved.tables === undefined ||
        (yield* job.onshape.microversion(job.mainId)) === main.microversionId;
      const primary = didLand(
        job.saved,
        main.features,
        isOneVersion ? hasValues : "unclear",
        placed,
      );
      // A later change can undo the selected tab alone. After an unanswered
      // document merge, a partial match can never authorize a second merge.
      let landed = primary;
      if (job.saved.siblings?.length) {
        const proven = primary === true && (yield* readSiblings(job, main.microversionId)) !== null;
        // Discard also looks for a manual merge. An unrelated save to main is
        // no proof of one, even if the selected part had no edits of its own.
        landed = proven || (mergeSentAt === null ? false : "unclear");
      }
      if (landed === "unclear") {
        // Neither the draft nor the branch may be replaced on a guess. Another look may tell.
        yield* rememberDoubt(job);
        if (mergeSentAt !== null && state._tag !== "discarded" && state._tag !== "failed")
          yield* job.setState({ _tag: "interrupted", during: "merging" });
        return { mayRefresh: false, isUnknown: true };
      }
      if (landed) {
        const { microversionId } = main;
        const result = { mergedInto: null, microversionId, unchecked: true };
        return { mayRefresh: yield* finishMerge(job, main, result), isUnknown: false };
      }
    }
    if (state._tag === "merging" || (state._tag === "interrupted" && state.during === "merging")) {
      // Without a rebuild there is no manually mergeable branch. A lost
      // response remains a Check or Discard, never permission to merge again.
      if (job.saved.sizeBranch) return { mayRefresh: false, isUnknown: true };
      const {
        problems = [],
        assemblies,
        otherPartsGone,
        alsoChanges,
        placed,
        looks,
        shape,
      } = checked ?? {};
      yield* job.setState({
        _tag: "ready-to-merge",
        problems,
        ...(assemblies === undefined ? {} : { assemblies }),
        ...(otherPartsGone === undefined ? {} : { otherPartsGone }),
        ...(alsoChanges === undefined ? {} : { alsoChanges }),
        ...(placed === undefined ? {} : { placed }),
        ...(shape === undefined ? {} : { shape }),
        ...(looks === undefined ? {} : { looks }),
      });
    }
    return { mayRefresh: false, isUnknown: hasMoved };
  });

  /** Turns the end of background work into a state the user can act on. */
  const settle = (
    job: Job,
    work: Effect.Effect<void, OnshapeError | BatchStopped | CadLocalError>,
  ) => {
    const interrupted = Effect.fnUntraced(function* (during: "applying" | "merging") {
      yield* job.set(cutOff(job.saved, during, yield* Clock.currentTimeMillis));
    });
    /** A 404 may mean the branch, but also the Part Studio or a feature in it. Only the branch itself can tell. */
    const isBranchGone = (failure: CadBatchFailure) => {
      const branchId = job.saved.batch.branchWorkspaceId;
      const mayBeGone =
        failure._tag === "rejected" &&
        failure.status === 404 &&
        (failure.step === "operation" || failure.step === "check");
      return mayBeGone && branchId !== null
        ? job.onshape.microversion(branchId).pipe(
            Effect.as(false),
            Effect.catch((error) =>
              Effect.succeed(BatchOnshape.isRejected(error) && error.status === 404),
            ),
          )
        : Effect.succeed(false);
    };
    const fail = Effect.fnUntraced(function* (failure: CadBatchFailure) {
      const { reason, mismatch } = failure._tag === "stopped" ? failure : {};
      yield* Effect.logWarning("A CAD batch stopped", {
        failure: failure._tag,
        ...(reason && { reason }),
        // The field, not what is in it.
        ...(mismatch && { field: mismatch.field }),
      });
      // Whether the write is there stays open, so nothing more goes to that branch.
      if (reason === "not-confirmed")
        return yield* job.set(withState(startedOver(job.saved), { _tag: "failed", failure }));
      if (!(yield* isBranchGone(failure))) {
        return yield* job.setState({ _tag: "failed", failure });
      }
      const next = withState(job.saved, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "branch-missing" },
      });
      return yield* job.set({ ...next, batch: { ...next.batch, branchWorkspaceId: null } });
    });
    const merging = () => job.saved.batch.state._tag === "merging";
    return work.pipe(
      Effect.catch((error) => {
        if (job.saved.batch.state._tag === "merged-unverified" && job.saved.sizeBranch)
          return Effect.void;
        if (error._tag === "BatchStopped") return fail(error.failure);
        if (isLocal(error)) return Effect.fail(error);
        // Main has the changes; only reading them back failed.
        if (job.saved.batch.state._tag === "merged-unverified") return Effect.void;
        const isUnknown = merging()
          ? mayHaveLanded(error)
          : error._tag === "OnshapeUnavailableError" && error.maybeSent;
        const { _tag } = job.saved.batch.state;
        // The card says of a check that every change is on the branch. Not when Onshape has refused one.
        const isAllSent = (job.saved.notApplied ?? []).length === 0;
        return isUnknown
          ? interrupted(merging() ? "merging" : "applying")
          : fail({
              _tag: "onshape",
              error,
              during: _tag === "merging" || (_tag === "checking" && isAllSent) ? _tag : "applying",
            });
      }),
      // Saving itself may be what failed, so this only frees the batch in memory.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        Effect.fnUntraced(function* (cause) {
          yield* Effect.logError("A CAD batch stopped unexpectedly", cause);
          const during = merging() ? "merging" : "applying";
          const now = yield* Clock.currentTimeMillis;
          const isMergedAlready = job.saved.batch.state._tag === "merged-unverified";
          if (job.saved.agreed) takeDrawing(job.saved.agreed.yesId)?.release();
          yield* SubscriptionRef.set(
            job.ref,
            isMergedAlready ? job.saved : cutOff(asAgreed(job.saved), during, now),
          );
        }),
      ),
      Effect.orDie,
      Effect.asVoid,
      // However it ended: somebody may merge the branch in Onshape as it is.
      Effect.ensuring(
        Effect.suspend(() =>
          job.saved.previewThread === undefined ? noteNewIds(job.threadId, job.saved) : Effect.void,
        ),
      ),
    );
  };

  const inBackground = (effect: Effect.Effect<void>) =>
    Effect.forkIn(Effect.interruptible(effect), scope);

  // All chats share the desktop's single apply queue. Keep the click ahead of
  // speculative work through the handoff from apply to the verified receipt.
  const sends = yield* FiberSet.make<void, never>();
  const runSend = (work: Effect.Effect<void>) =>
    FiberSet.run(sends, Effect.interruptible(work), { startImmediately: false });

  /** Counts as a Send from here on, so that no check begins or goes on meanwhile. */
  const asSending = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const isOver = Deferred.makeUnsafe<void>();
      return runSend(Deferred.await(isOver)).pipe(
        Effect.andThen(effect),
        Effect.ensuring(Deferred.succeed(isOver, undefined)),
      );
    });

  /** Also while the user decides, so that a click on Merge finds nothing before it. */
  const isSending = Effect.fnUntraced(function* (documentId: OnshapeDocumentId) {
    return (yield* FiberSet.size(sends)) > 0 || (yield* openCard(documentId)) !== null;
  });

  /** Until a check may have its turn, or has to wait for a card, which can open while another chat still sends. */
  const awaitTurn = (documentId: OnshapeDocumentId) =>
    Effect.race(
      FiberSet.awaitEmpty(sends),
      SubscriptionRef.changes(cardNews).pipe(
        Stream.mapEffect(() => openCard(documentId)),
        Stream.filter((card) => card !== null),
        Stream.runHead,
      ),
    );

  /** Saves `next` and starts the work on it, or does neither. */
  const startWork = (job: Job, next: SavedBatch, work: Effect.Effect<void>) =>
    asSending(
      // Before the save, because a check that goes on meanwhile can write once more.
      makeWay.pipe(
        Effect.andThen(holdDrawing(job.threadId, next)),
        Effect.andThen(job.set(next)),
        Effect.onError(() =>
          Effect.sync(() => {
            if (next.agreed) takeDrawing(next.agreed.yesId)?.release();
          }),
        ),
        Effect.tap(() => runSend(work)),
        Effect.map(published),
      ),
    ).pipe(Effect.uninterruptible);

  const startApply = Effect.fn("CadBatches.startApply")(function* (
    job: Job,
    next: SavedBatch,
    wait = 0,
  ) {
    // Its lists are as that version of the API writes them, and may mean something else in this one.
    if (!isOfThisApp(next) || !maySend(next)) return yield* requestError("batch-of-other-app");
    return yield* startWork(
      job,
      withState(next, { _tag: "applying", appliedOperations: appliedOperations(next) }),
      settle(job, applyBatch(job, wait)).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            mergeAsAgreed({ threadId: job.threadId, batchId: job.saved.batch.batchId }),
          ),
        ),
        Effect.andThen(
          Effect.suspend(() =>
            showUnseen({ threadId: job.threadId, batchId: job.saved.batch.batchId }),
          ),
        ),
      ),
    );
  });

  /** Steps main already had are not sent, so the count of steps is not the count of operations. */
  const appliedOperations = (saved: SavedBatch) =>
    saved.start === null
      ? 0
      : (stepsOf(saved, saved.start).steps[saved.landedSteps]?.operationIndex ??
        saved.batch.plan.operations.length);

  /** `settleMerge` for a click, which also finishes what a landed merge leaves to do. */
  const settleFor = Effect.fn("CadBatches.settleFor")(function* (job: Job, input: CadBatchInput) {
    const { isUnknown } = yield* whileFinishing(
      input.threadId,
      "checking",
      settleMerge(job).pipe(
        Effect.tap(({ mayRefresh }) =>
          mayRefresh
            ? beginFinishing(input.threadId, "updating").pipe(
                Effect.flatMap(({ end }) =>
                  inBackground(updateAfterMerge(input, mayRefresh).pipe(Effect.ensuring(end))),
                ),
                Effect.uninterruptible,
              )
            : Effect.void,
        ),
      ),
    );
    return { isUnknown };
  });

  /** `settleFor` when it may go on without an answer, because main's Part Studio is gone. */
  const settleIfThere = (job: Job, input: CadBatchInput) =>
    settleFor(job, input).pipe(
      Effect.catchIf(
        (error) => BatchOnshape.isRejected(error) && error.status === 404,
        () => Effect.succeed({ isUnknown: true }),
      ),
      BatchOnshape.refusedMeansBlocked,
    );

  /** An earlier batch's job that asks main as the draft would now. The user may have synced since. */
  const jobAsNow = (
    threadId: ThreadId,
    ref: Ref,
    previous: SavedBatch,
    { accountId }: CadManifest,
  ) => jobFor(threadId, ref, { ...previous, accountId });

  /**
   * Whether main holds something that it did not when it was `synced`. False when main's Part Studio is
   * gone.
   */
  const holdsNew = Effect.fn("CadBatches.holdsNew")(
    function* (job: Job, synced: OnshapeMicroversionId, isIn: (main: Features) => boolean) {
      // An unchanged main costs no feature list.
      if ((yield* job.onshape.microversion(job.mainId)) === synced) return false;
      const { features } = yield* job.onshape.features(job.mainId);
      return isIn(features);
    },
    Effect.catchIf(
      (error) => BatchOnshape.isRejected(error) && error.status === 404,
      () => Effect.succeed(false),
    ),
    BatchOnshape.refusedMeansBlocked,
  );

  /**
   * Makes sure that a thread's earlier batch is over, and nothing of it is left in Onshape. Main is
   * asked first about a merge that may have landed. Fails with `landed` if the draft is from before one.
   */
  const requireOver = Effect.fn("CadBatches.requireOver")(function* (
    threadId: ThreadId,
    ref: Ref,
    previous: SavedBatch,
    { sameSource, landed }: { sameSource: boolean; landed: CadRequestError["reason"] },
  ) {
    const { state, batchId } = previous.batch;
    // A draft from another source was synced or imported since, so it holds none of that batch.
    if (state._tag === "failed" && sameSource && mayBeMerged(previous)) {
      const job = jobFor(threadId, ref, previous);
      yield* settleFor(job, { threadId, batchId }).pipe(BatchOnshape.refusedMeansBlocked);
      if (hasLanded(job.saved.batch.state)) return yield* requestError(landed);
    }
    const merged = hasLanded(state);
    if (merged && sameSource) return yield* requestError(landed);
    const over = merged || state._tag === "discarded" || state._tag === "failed";
    if (!over || previous.creatingBranch || branchesOf(previous).length > 0)
      return yield* requestError("batch-in-progress");
  });

  /** A part's first merge is for good, and would leave copies on an assembly of another document behind. */
  const requireWithCopies = Effect.fn("CadBatches.requireWithCopies")(function* (
    threadId: ThreadId,
    to: Workspace,
  ) {
    const on = yield* placedSends.copiesOn({ threadId });
    if (on !== null && !isSameWorkspace(on, to)) return yield* requestError("assembly-elsewhere");
  });

  /**
   * Once the part goes to another Part Studio, nobody looks again at what a merge left in this one. So
   * this counts every batch for this Part Studio, whatever was synced since, and asks main also about a
   * discarded one: its merge can have landed while Discard ran.
   */
  const setTarget = Effect.fn("CadBatches.setTarget")(
    function* (input: CadSetTargetInput) {
      const { threadId } = input;
      const ref = yield* open(threadId);
      const { manifest, revision } = yield* mirror.readDraft({ threadId });
      if (revision !== input.revision) return yield* requestError("draft-changed");
      const target = Option.getOrNull(PartStudioReads.parseTabUrl(input.url));
      if (target !== null) yield* requireWithCopies(threadId, target);
      const previous = yield* SubscriptionRef.get(ref);
      if (previous !== null) {
        const { batchId, plan, state } = previous.batch;
        const placed = plan.source.elementId === manifest?.source.elementId ? manifest : null;
        const sameSource = placed !== null;
        const landed = "already-in-onshape";
        if (state._tag === "discarded" && placed !== null && mayBeMerged(previous)) {
          const job = jobAsNow(threadId, ref, previous, placed);
          yield* settleIfThere(job, { threadId, batchId });
          if (hasLanded(job.saved.batch.state)) return yield* requestError(landed);
        }
        yield* requireOver(threadId, ref, previous, { sameSource, landed });
        if (placed !== null && previous.earlierFeatureIds !== undefined) {
          const made = new Set(partFeatureIds(previous));
          const job = jobAsNow(threadId, ref, previous, placed);
          const isIn = (main: Features) => idsOf(main).some((id) => made.has(id));
          if (yield* holdsNew(job, placed.source.microversionId, isIn))
            return yield* requestError(landed);
        }
      }
      return yield* mirror.setTarget(input);
    },
    (effect, { threadId }) => actions.withLock(threadId, effect),
  );

  /**
   * The draft to send. One that another version of Weaver read is read again first, which keeps its edits
   * unless the features have changed in Onshape as well.
   */
  const asThisAppReadsIt = Effect.fn("CadBatches.asThisAppReadsIt")(function* (
    threadId: ThreadId,
    draft: CadDraft & { readonly manifest: CadManifest },
  ) {
    if (isOfThisApp(draft.manifest)) return draft;
    // Nothing was read into it yet, and only the check of its place says that something is there by now.
    if (draft.baseFeatures.length === 0)
      return { ...draft, manifest: { ...draft.manifest, apiVersion: OnshapeApiVersion.literal } };
    yield* together.syncPart({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "draft-has-edits",
        () => Effect.fail(requestError("draft-of-other-app")),
      ),
    );
    const { manifest, ...now } = yield* mirror.readDraft({ threadId });
    // Someone edited it in between, and nobody has clicked Apply on that.
    if (manifest === null || now.revision !== draft.revision + 1)
      return yield* requestError("draft-changed");
    if (now.workingFilesProblem !== null) return yield* requestError("invalid-edit");
    return { ...now, manifest };
  });

  /** Each is read whole. */
  const MOST_TO_OPEN = 3;
  /**
   * Opens a Part Studio of the assembly's own document, so that what is placed can go through it like beside any
   * other part. Whatever else is open stays, unless it is of another document and the user agreed to close it.
   */
  const openForPlaces = Effect.fn("CadBatches.openForPlaces")(function* (
    threadId: ThreadId,
    ref: Ref,
    placing: NonNullable<CadApplyInput["placing"]>,
    closes: number | undefined,
  ) {
    const { on } = placing;
    const seen = { threadId, ...placing };
    yield* placedSends.whileAsSeen(seen, Effect.void);
    const open = yield* mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
    const source = open?.manifest?.source;
    // Opened or started since the user looked, or here to be sent as it is.
    if (open !== null && (open.revision !== closes || !source || isSameWorkspace(on, source)))
      return yield* requestError("draft-changed");
    // They are copies of the part that would be closed.
    if ((yield* placedSends.copiesOn({ threadId })) !== null)
      return yield* requestError("assembly-elsewhere");
    const previous = yield* SubscriptionRef.get(ref);
    if (previous !== null) {
      const ways = { sameSource: false, landed: "already-merged" } as const;
      yield* requireOver(threadId, ref, previous, ways);
    }
    let opened: CadDraft | null = open;
    const tried: Array<OnshapeElementId> = [];
    let openedCount = 0;
    while (openedCount < MOST_TO_OPEN) {
      const next = yield* placedSends.studioFor({ threadId, on, tried });
      if (next === null) break;
      tried.push(next);
      const before = opened?.revision ?? null;
      const revision = yield* mirror
        .importPartStudio(
          {
            threadId,
            url: `https://cad.onshape.com/documents/${on.documentId}/w/${on.workspaceId}/e/${next}`,
            ...(before !== null && { discardRevision: before }),
          },
          { revision: before, during: (replace) => placedSends.whileAsSeen(seen, replace) },
        )
        .pipe(
          Effect.catchIf(
            // Somebody has deleted that tab since the robot was read.
            (error) => error._tag === "CadRequestError" && error.reason === "not-a-part-studio",
            () => Effect.succeed(null),
          ),
        );
      if (revision === null) continue;
      openedCount += 1;
      opened = yield* mirror.readDraft({ threadId });
      // Somebody worked on it already, which the user has not seen.
      if (opened.revision !== revision) return yield* requestError("draft-changed");
      // Nothing can be sent through one whose rollback bar somebody has left in the middle.
      if (opened.manifest?.isRolledToEnd === true) return opened;
    }
    // Without a better one, the send says what is wrong with the last one, which is open now.
    if (opened !== null && opened !== open) return opened;
    return yield* requestError("no-part-studio");
  });

  /** Capture the part and its shared values once, the same way for a preview and a Send. */
  const snapshot = Effect.fn("CadBatches.snapshot")(function* (
    now: CadDraft & { readonly manifest: CadManifest },
  ) {
    const operations = yield* Effect.fromResult(
      diffFeatures(now.baseFeatures, now.workingFeatures),
    );
    const { variableChanges, variableStudios, partLooks = [] } = now;
    const base = variableStudios.filter((table) =>
      variableChanges.some(({ elementId }) => elementId === table.elementId),
    );
    const next: SavedBatch = {
      formatVersion: 1,
      batch: {
        batchId: CadBatchId.make(yield* random.uuidV4().pipe(Effect.orDie)),
        plan: {
          source: now.manifest.source,
          draftRevision: now.revision,
          operations,
          ...(variableChanges.length > 0 && { variableChanges }),
          ...(partLooks.length > 0 && { partLooks }),
        },
        state: { _tag: "draft" },
        branchWorkspaceId: null,
        checkedAgainst: null,
        featureIds: {},
        createdAt: DateTime.formatIso(yield* DateTime.now),
      },
      accountId: now.manifest.accountId,
      apiVersion: now.manifest.apiVersion,
      baseFeatures: now.baseFeatures,
      workingFeatures: now.workingFeatures,
      needsVariables:
        now.variableTables.some(
          (table) =>
            table.variables.length > 0 &&
            !variableStudios.some(({ elementId }) => elementId === changeableStudioOf(table)),
        ) ||
        operations.some((op) => "feature" in op && op.feature.featureType === "assignVariable"),
      ...(now.manifest.isRolledToEnd && { isRolledToEnd: true }),
      historySince: now.placementSince ?? now.historySince,
      start: null,
      ...(base.length > 0 && { tables: { base, start: null, isSent: false, checked: [] } }),
      ...(now.manifest.unseenReferences && { unseenReferences: now.manifest.unseenReferences }),
      statuses: now.manifest.featureStatuses,
      movedRollbackBar: false,
      landedSteps: 0,
      checked: null,
      creatingBranch: false,
      retiredBranches: [],
      createdFeatureIds: [],
      mergeSentAt: null,
    };
    return next;
  });

  /** Freeze one revision. The same Variable Studio can appear in many tabs but has one write. */
  const documentSnapshot = Effect.fn("CadBatches.documentSnapshot")(function* (
    threadId: ThreadId,
    selected: CadDraft & { readonly manifest: CadManifest },
    frozen?: readonly CadDraft[],
  ) {
    const first = yield* snapshot(selected);
    if (!selected.documentHistory && !frozen?.length) return first;
    const [current, ...others] = frozen
      ? [selected, ...frozen]
      : yield* mirror.readDocument({ threadId });
    if (current?.revision !== selected.revision) return yield* requestError("draft-changed");
    const tabs: Tab[] = [];
    const summary: NonNullable<CadDraft["otherParts"]>[number][] = [];
    const base = new Map(first.tables?.base.map((table) => [table.elementId, table]));
    const changes = [...selected.variableChanges];
    for (const tab of others) {
      const { manifest } = tab;
      if (
        !manifest ||
        !isSameWorkspace(selected.manifest.source, manifest.source) ||
        manifest.accountId !== selected.manifest.accountId ||
        tab.revision !== selected.revision
      )
        return yield* requestError("draft-changed");
      if (
        tab.workingFilesProblem !== null ||
        misleadingProblem(tab.baseFeatures, tab.workingFeatures) !== null
      )
        return yield* requestError("invalid-edit");
      const part = yield* snapshot({ ...tab, manifest });
      const { operations, partLooks = [] } = part.batch.plan;
      const count = operations.length + partLooks.length;
      const addsTable = tab.variableChanges.some(({ elementId }) => !base.has(elementId));
      if (
        tab.variableChanges.some(
          ({ elementId }) => !part.tables?.base.some((t) => t.elementId === elementId),
        )
      )
        return yield* requestError("draft-changed");
      for (const table of part.tables?.base ?? []) {
        const known = base.get(table.elementId);
        if (known) {
          const here = (change: CadDraft["variableChanges"][number]) =>
            change.elementId === table.elementId;
          if (
            !sameRows(known, table) ||
            !sameJson(changes.filter(here), tab.variableChanges.filter(here))
          )
            return yield* requestError("draft-changed");
          continue;
        }
        base.set(table.elementId, table);
        changes.push(
          ...tab.variableChanges.filter(({ elementId }) => elementId === table.elementId),
        );
      }
      if (!count && !addsTable) continue;
      if (!isOfThisApp(part)) return yield* requestError("draft-of-other-app");
      tabs.push({
        ...partOf(part),
        ...(partLooks.length && { looks: { bodies: [], isSending: false, sent: [] } }),
      });
      summary.push({ name: manifest.name, source: manifest.source, count });
    }
    if (!tabs.length) return first;
    const plan = {
      ...first.batch.plan,
      otherParts: summary,
      ...(changes.length && { variableChanges: changes }),
    };
    return {
      ...first,
      // A server that understands only one tab must not resume this job.
      formatVersion: 2,
      siblings: tabs,
      batch: { ...first.batch, plan },
      ...(base.size && {
        tables: { base: [...base.values()], start: null, isSent: false, checked: [] },
      }),
    } satisfies SavedBatch;
  });

  // Never replay the click or compare with a newer workspace. Only replace
  // the precise local inputs of this Send, or finish its already imported robot.
  const restoreCopy = Effect.fn("CadBatches.restoreCopy")(function* (
    job: Job,
    microversionId: OnshapeMicroversionId,
    sizeFeatures: Sent["sizeFeatures"],
  ) {
    const { threadId, saved } = job;
    const { plan } = saved.batch;
    const draft = yield* mirror.readDraft({ threadId }).pipe(
      Effect.catchIf(
        (error) => error._tag === "CadRequestError" && error.reason === "no-local-copy",
        () => Effect.succeed(null),
      ),
    );
    const manifest = draft?.manifest;
    if (
      !draft ||
      !manifest ||
      manifest.accountId !== saved.accountId ||
      manifest.apiVersion !== saved.apiVersion ||
      draft.workingFilesProblem !== null ||
      !isSamePart(manifest.source, plan.source)
    )
      return;
    if (manifest.source.microversionId !== microversionId) {
      if (draft.revision !== plan.draftRevision || plan.placed || saved.historySince === undefined)
        return;
      const now = yield* documentSnapshot(threadId, { ...draft, manifest });
      if (!samePreviewInputs(saved, now)) return;
      const merged = checkedMerge(job, microversionId, DateTime.formatIso(yield* DateTime.now));
      const sent = sentDraft(saved, merged ?? undefined, sizeFeatures);
      if (!sent) return;
      yield* mirror.sync({
        threadId,
        sent,
        discardRevision: plan.draftRevision,
        expectedMicroversionId: microversionId,
      });
    } else if (saved.checked?.isUnseen) {
      const reading = yield* mirror.resumeShape({
        threadId,
        source: manifest.source,
        accountId: saved.accountId,
      });
      if (reading) reading.addObserver(adoptingBase(threadId, saved.batch.batchId));
    }
    yield* together.syncRobot({
      threadId,
      resume: { base: plan.source, accountId: saved.accountId, microversionId },
    });
    const robot = Option.getOrNull(yield* Stream.runHead(together.robotStatus({ threadId })));
    // The copy or the assembly list may have taken time. Check Main again before deletion.
    if (
      (robot || manifest.source.microversionId !== microversionId) &&
      branchesOf(saved).length &&
      (yield* job.onshape.microversion(job.mainId)) !== microversionId
    )
      return yield* requestError("main-keeps-changing");
  });

  // The user may open a different chat. Inspect saved batches on sign-in without
  // opening every chat or keeping its feature lists in memory.
  const finishAfterRestart = Effect.fnUntraced(function* (accountId: OnshapeUserId) {
    const checks = yield* readChecks();
    const selected = new Map<CadBatchId, NonNullable<Sent["sizeFeatures"]>>();
    for (const check of checks.values()) {
      if (check.accountId !== accountId) continue;
      const read = yield* sizes.start(check, reportSizeTabs);
      if (read && !check.complete) selected.set(check.batchId, read);
    }
    if (!(yield* fs.exists(batchesDir))) return;
    for (const name of yield* fs.readDirectory(batchesDir)) {
      if (!name.endsWith(".json")) continue;
      yield* Effect.gen(function* () {
        const threadId = ThreadId.make(decodeURIComponent(name.slice(0, -5)));
        if (path.basename(fileOf(threadId)) !== name) return;
        const ref = refs.get(threadId);
        const saved = ref ? yield* SubscriptionRef.get(ref) : yield* load(fileOf(threadId));
        if (!saved || saved.accountId !== accountId || !needsFinishing(saved)) return;
        const input = { threadId, batchId: saved.batch.batchId };
        const job = yield* jobOf(input);
        const version = job.saved.finishingAt;
        // A live Send owns its own cleanup, even when sign-in changes mid-refresh.
        if (!version || !restoredMerges.has(job.saved) || job.saved.accountId !== accountId) return;
        const check = checks.get(input.batchId);
        const sizeFeatures =
          check?.threadId === threadId &&
          check.merged === version &&
          sameJson(check.source, job.saved.batch.plan.source)
            ? selected.get(input.batchId)
            : undefined;
        const restore = actions.withLock(
          threadId,
          Effect.gen(function* () {
            if ((yield* SubscriptionRef.get(job.ref)) !== job.saved) return false;
            // A restore since the merge can leave the branch as the only copy.
            if ((yield* job.onshape.microversion(job.mainId)) !== version) return false;
            yield* restoreCopy(job, version, sizeFeatures);
            yield* removeBranches(job, { onlyUnchanged: true });
            return true;
          }),
        );
        // One slow robot must not block work in this chat or recovery in another.
        yield* inBackground(
          whileFinishing(
            threadId,
            "restoring",
            restore.pipe(
              Effect.flatMap((started) => (started ? finishDrawing(input) : Effect.void)),
            ),
          ).pipe(logOnly("Could not finish a CAD merge after restart")),
        );
      }).pipe(logOnly("Could not read a saved CAD merge"));
    }
  });
  yield* bridge.session.pipe(
    Stream.map((session) => (session._tag === "signed-in" ? session.accountId : null)),
    Stream.changes,
    Stream.runForEach((id) =>
      id ? finishAfterRestart(id).pipe(logOnly("Could not read CAD batches")) : Effect.void,
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  // A document has one preview, even when two chats have it open. A preview never uses the
  // thread's batch ref, whose contents are what Merge, Discard and the Send card can see.
  const previews = yield* KeyedLock.make<OnshapeDocumentId>();
  // The preview keeps its lock through the last write and the decision to take
  // its branch. A waiting Send owns only the frozen click until that decision.
  type PendingDrawing = Effect.Success<ReturnType<typeof readBranch>> & {
    readonly faces: Fiber.Fiber<Effect.Success<ReturnType<typeof saveShape>>>;
    readonly parts: ReturnType<typeof readParts>;
  };
  interface Drawing {
    readonly job: Job;
    readonly scheduled: boolean;
    readonly joining: Deferred.Deferred<Job>;
    reads?: {
      readonly branchId: OnshapeWorkspaceId;
      readonly microversionId: OnshapeMicroversionId;
      readonly parts: ReturnType<typeof readParts>;
      readonly users: Fiber.Fiber<
        Effect.Success<ReturnType<typeof findUsers>>,
        Effect.Error<ReturnType<typeof findUsers>>
      >;
    };
    verified?: {
      readonly now: BatchOnshape.BranchFeatures;
      readonly stillLost: ReturnType<typeof lostIn>;
      readonly problems: ReadonlyArray<CadFeatureProblem>;
    };
    early?: {
      readonly microversionId: OnshapeMicroversionId;
      readonly list?: Fiber.Fiber<
        BatchOnshape.BranchFeatures,
        Effect.Error<ReturnType<typeof readBranchFeatures>>
      >;
    };
    pending?: PendingDrawing;
    partial?: { readonly faces: PendingDrawing["faces"]; readonly omitted: number };
    readonly finished: Deferred.Deferred<boolean>;
    release?: Deferred.Deferred<boolean>;
    /** Stopped for a click, not because its draft has changed. So it is still due. */
    madeWay?: true;
  }
  const drawingNow = new Map<OnshapeDocumentId, Drawing>();
  const lastUse = new Map<OnshapeDocumentId, number>();
  const forgetPreview = (file: string) =>
    fs
      .remove(recordsOf(file), { force: true })
      .pipe(Effect.andThen(fs.remove(file, { force: true })));
  const readPreview = Effect.fn("CadBatches.readPreview")(function* (
    documentId: OnshapeDocumentId,
    file = previewFile(documentId),
  ) {
    const saved = yield* load(file);
    if (!saved) return null;
    if (
      saved.previewThread === undefined ||
      saved.batch.plan.source.documentId !== documentId ||
      saved.agreed ||
      saved.mergeSentAt !== null
    )
      return yield* requestError("storage-failed");
    // A waiting Send already has the preview's batch id. Only a saved workspace
    // proves that it took the branch before a crash interrupted the handoff.
    const sent = yield* load(fileOf(saved.previewThread));
    if (
      sent?.batch.batchId === saved.batch.batchId &&
      saved.batch.branchWorkspaceId !== null &&
      branchesOf(sent).some((branch) => branch.workspaceId === saved.batch.branchWorkspaceId)
    ) {
      yield* forgetPreview(file).pipe(Effect.catch(storageFailed));
      return null;
    }
    return jobFor(
      saved.previewThread,
      yield* SubscriptionRef.make<SavedBatch | null>(saved),
      saved,
      file,
    );
  });

  /** Only delete a workspace made for this preview, still at the end of our own writes. After a
   * crash the last answer may still be in the step log and its history not yet checked. */
  const retirePreview = Effect.fn("CadBatches.retirePreview")(function* (
    job: Job,
    /** Of the click itself, or before one. Then nothing is deleted once a click comes, and this gives null. */
    isOfClick: boolean,
  ) {
    const { documentId } = job.saved.batch.plan.source;
    // A call that waits behind others would delete what somebody else does on the branch meanwhile.
    const givesWay = isOfClick
      ? Effect.succeed(false)
      : Effect.map(
          isSending(documentId),
          (sending) => sending || [...drawingNow.keys()].some((id) => id !== documentId),
        );
    if (job.saved.creatingBranch) {
      yield* Effect.sleep(yield* lateFor(job.saved.lostAt));
      yield* adoptBranches(job);
    }
    const { batch, retiredBranches, versionAfter } = job.saved;
    const id = batch.branchWorkspaceId;
    const branches = [
      ...retiredBranches,
      ...(id
        ? [
            {
              workspaceId: id,
              microversionId: versionAfter ?? batch.checkedAgainst,
              isProven: isAllProven(job.saved),
            },
          ]
        : []),
    ];
    const kept: Array<SavedBatch["retiredBranches"][number]> = [];
    for (const { workspaceId, microversionId, isProven } of branches) {
      if (workspaceId === job.mainId) continue;
      if (yield* givesWay) return null;
      if (!isProven && id === workspaceId && versionAfter) {
        const history = yield* verifyHistory(job, id).pipe(
          Effect.catchIf(
            (error) =>
              (isStopped(error) &&
                error.failure._tag === "rejected" &&
                error.failure.status === 404) ||
              isForeignWork(error),
            () => Effect.succeed(null),
          ),
        );
        if (history) job.remember(looked(job.saved, history));
      }
      // Right after Undo, history may prove our write before the version read sees it.
      const current = yield* untilConfirmed(
        job.onshape.microversion(workspaceId),
        (version) => workspaceId === id && isBeforeOurs(job.saved, version),
      ).pipe(
        Effect.catchIf(
          (error) => BatchOnshape.isRejected(error) && error.status === 404,
          () => Effect.succeed(null),
        ),
      );
      if (current === null) continue;
      // Right before it is deleted.
      if (yield* givesWay) return null;
      if (
        current === microversionId &&
        (isProven || (id === workspaceId && isAllProven(job.saved)))
      )
        yield* job.onshape.deleteBranch(workspaceId);
      else kept.push({ workspaceId, microversionId: current, isProven: false });
    }
    // An edit we cannot attribute to Weaver ends automatic cleanup. Preserve the evidence,
    // but do not keep asking Onshape about a workspace someone else is using.
    if (kept.length) yield* movePreview(job, "unverified");
    else if (job.saved.picture && job.file === previewFile(batch.plan.source.documentId)) {
      yield* fs.remove(recordsOf(job.file), { force: true });
      yield* fs.rename(job.file, pictureFile(job.threadId));
    } else yield* forgetPreview(job.file);
    if (job.file === previewFile(batch.plan.source.documentId))
      lastUse.delete(batch.plan.source.documentId);
    return kept;
  });

  /** Collapse the step log before moving the file. A different account may still preview this document. */
  const movePreview = Effect.fn("CadBatches.movePreview")(function* (
    job: Job,
    kind: "pending" | "unverified",
  ) {
    const {
      batchId,
      plan: {
        source: { documentId },
      },
    } = job.saved.batch;
    const saved = job.saved;
    yield* job.set(
      saved.creatingBranch && saved.lostAt === undefined
        ? { ...saved, lostAt: yield* Clock.currentTimeMillis }
        : saved,
    );
    yield* fs.rename(
      job.file,
      path.join(previewsDir, documentId + "." + encodeURIComponent(batchId) + "." + kind + ".json"),
    );
  });

  // Lost connections leave the file for the next pass. After a restart no chat has claimed it
  // yet. Give a branch creation whose reply was lost time to finish before looking for it.
  const sweep = Effect.gen(function* () {
    if (!(yield* fs.exists(previewsDir))) return;
    for (const name of yield* fs.readDirectory(previewsDir)) {
      const [id] = name.split(".");
      const pending = name.endsWith(".pending.json");
      if (!isDocumentId(id) || (!pending && name !== id + ".json")) continue;
      yield* previews
        .withLock(
          id,
          Effect.gen(function* () {
            // Its calls would come before the ones of a click.
            if (yield* isSending(id)) return;
            const last = lastUse.get(id);
            if (
              !pending &&
              last !== undefined &&
              (yield* Clock.currentTimeMillis) - last < 10 * 60_000
            )
              return;
            const job = yield* readPreview(id, path.join(previewsDir, name));
            if (job) yield* retirePreview(job, false);
          }),
        )
        .pipe(logOnly("Could not retire a CAD preview"));
    }
  });
  yield* sweep.pipe(
    logOnly("Could not read CAD previews"),
    Effect.repeat(Schedule.spaced("1 minute")),
    Effect.forkScoped,
  );
  /** Deletes the branch of a check, or leaves it for later when a click comes first. */
  const retireOrLeave = Effect.fn("CadBatches.retireOrLeave")(function* (job: Job) {
    const kept = yield* retirePreview(job, false).pipe(Effect.orElseSucceed(() => undefined));
    if (kept) return;
    yield* movePreview(job, "pending");
    if (kept === null) yield* sweepAfterClick(job.saved.batch.plan.source.documentId);
  });
  /** For a check that has left its branch behind for a click. The branch goes as soon as the click is through. */
  const sweepAfterClick = Effect.fn("CadBatches.sweepAfterClick")(
    function* (documentId: OnshapeDocumentId) {
      do {
        yield* FiberSet.awaitEmpty(sends);
        yield* awaitCards(documentId);
        yield* sweep;
        // The next click may have been faster.
      } while (yield* isSending(documentId));
    },
    logOnly("Could not read CAD previews"),
    Effect.forkIn(scope),
  );

  /** A complete replacement of one table or one feature's parameters leaves nothing of
   * the previous edit behind. Keep the original base and ownership proof, never the check,
   * answers or model id. applyBatch checks the branch version again before the first write. */
  const onPreviousBranch = (old: SavedBatch, part: SavedBatch): SavedBatch | null => {
    const { batch, checked, start, versionAfter, ownVersions, historyRead, provenWrites } = old;
    const { branchWorkspaceId, checkedAgainst, plan } = batch;
    if (
      // Replacing one size cannot undo an edit on another tab of the old branch.
      old.siblings?.length ||
      part.siblings?.length ||
      !branchWorkspaceId ||
      !start ||
      !versionAfter ||
      !ownVersions ||
      !historyRead ||
      !provenWrites ||
      !isAllProven(old) ||
      (old.picture?.microversionId ?? checked?.microversionId) !== versionAfter ||
      (old.picture ? batch.state._tag !== "draft" : batch.state._tag !== "ready-to-merge") ||
      old.retiredBranches.length ||
      old.accountId !== part.accountId ||
      old.apiVersion !== part.apiVersion ||
      checkedAgainst !== plan.source.microversionId ||
      !sameJson(plan.source, part.batch.plan.source) ||
      !sameJson(old.baseFeatures, part.baseFeatures) ||
      plan.partLooks?.length ||
      part.batch.plan.partLooks?.length
    )
      return null;
    const next = {
      ...part,
      start,
      statuses: old.statuses,
      versionAfter,
      ownVersions,
      historyRead,
      provenWrites,
      batch: { ...part.batch, branchWorkspaceId, checkedAgainst },
    };
    if (part.tables || old.tables) {
      if (
        !part.tables ||
        old.tables?.start?.length !== 1 ||
        !sameJson(old.tables.base, part.tables.base) ||
        plan.operations.length ||
        part.batch.plan.operations.length
      )
        return null;
      const [previous] = withValues(old.tables.start, valuesOf(old));
      if (!previous) return null;
      const replacing = { ...next, tables: { ...part.tables, start: old.tables.start, previous } };
      return changedTables(replacing).length === 1 ? replacing : null;
    }
    // Picks, even when they are parameters too, can keep ids from the previous edit.
    // Require the whole feature, including parameter order and presence, to match its base.
    const withoutSizes = (feature: OnshapeFeature) => ({
      ...feature,
      parameters: Array.isArray(feature.parameters)
        ? feature.parameters.map((parameter: Schema.Json) =>
            isJsonObject(parameter) &&
            parameter.btType === "BTMParameterQuantity-147" &&
            typeof parameter.expression === "string"
              ? { ...parameter, expression: "" }
              : parameter,
          )
        : feature.parameters,
    });
    const update = (saved: SavedBatch) => {
      const { steps } = stepsOf(saved, start);
      const [one] = steps;
      return steps.length === 1 &&
        one?._tag === "update" &&
        sameJson(withoutSizes(one.from), withoutSizes(one.to))
        ? one.to.featureId
        : null;
    };
    const id = update(old);
    return id && id === update(part) ? next : null;
  };

  const previewResult = ({ batch, checked, picture, madeFor }: SavedBatch): BranchPreview => {
    const {
      batchId,
      state,
      plan: { draftRevision },
    } = batch;
    const modelId =
      state._tag === "draft"
        ? picture?.modelId
        : state._tag === "ready-to-merge" || state._tag === "merging"
          ? checked?.modelId
          : undefined;
    const microversionId =
      state._tag === "draft" ? picture?.microversionId : checked?.microversionId;
    const partIds = state._tag === "draft" ? picture?.listed && picture.partIds : checked?.partIds;
    if (modelId && microversionId)
      return {
        _tag: "ready",
        // Only one studio's mesh is replaced in the synced assembly.
        ...(batch.checkedAgainst === batch.plan.source.microversionId &&
          !batch.plan.otherParts?.length && { microversionId, ...(partIds && { partIds }) }),
        draftRevision,
        batchId,
        modelId,
        featureIds: batch.featureIds,
      };
    if (state._tag === "interrupted")
      return { _tag: "unavailable", draftRevision, reason: "offline" };
    if (state._tag === "failed") {
      const { failure } = state;
      if (failure._tag === "rebuild-failed") {
        // Onshape assigns new ids to additions. Only the draft ids can be edited here.
        const editable = (id: OnshapeFeatureId) => {
          const local = madeFor?.[id];
          return local && batch.featureIds[local] === id ? local : id;
        };
        const problems = failure.problems.map((problem) => ({
          ...problem,
          featureId: editable(problem.featureId),
          ...(problem.causedBy && { causedBy: editable(problem.causedBy) }),
        }));
        return { _tag: "failed", draftRevision, problems };
      }
      if (failure._tag === "other-part-studio" && failure.problems.length)
        return { _tag: "failed", draftRevision, problems: failure.problems, studio: failure.name };
      if (failure._tag === "rejected" && [401, 403].includes(failure.status))
        return { _tag: "unavailable", draftRevision, reason: "permission" };
      if (failure._tag === "onshape")
        return { _tag: "unavailable", draftRevision, reason: "offline" };
    }
    return { _tag: "unavailable", draftRevision, reason: "unknown" };
  };

  const refusedCheck = (saved: SavedBatch | null, part: SavedBatch) =>
    saved?.refusal?._tag === "failed" &&
    saved.batch.state._tag === "discarded" &&
    !saved.batch.state.mayBeInMain &&
    saved.batch.checkedAgainst === part.batch.plan.source.microversionId &&
    saved.batch.plan.draftRevision === part.batch.plan.draftRevision &&
    samePreviewInputs(saved, part, "refusal")
      ? saved.refusal
      : null;

  // Only actual rebuilds count, never a cache hit or time queued behind another edit.
  const previewSeconds = new Map<string, number>();
  const partKey = ({ documentId, workspaceId, elementId }: CadPartStudioRef) =>
    [documentId, workspaceId, elementId].join("/");
  const readable = Effect.fnUntraced(function* (
    threadId: ThreadId,
    result: Extract<BranchPreview, { _tag: "ready" }>,
  ) {
    const file = yield* models
      .read({ threadId, source: { _tag: "batch", batchId: result.batchId } })
      .pipe(Effect.orElseSucceed(() => null));
    return file?.modelId === result.modelId;
  });
  const keptPreview = Effect.fnUntraced(function* (
    threadId: ThreadId,
    part: SavedBatch,
    old: SavedBatch,
  ) {
    if (
      old.previewThread !== threadId ||
      !isOfThisApp(old) ||
      !samePreviewInputs(
        old,
        withEarlierTabs(part, yield* SubscriptionRef.get(yield* open(threadId))),
      )
    )
      return null;
    const result = previewResult(old);
    if (result._tag !== "ready" || !(yield* readable(threadId, result))) return null;
    return { ...result, draftRevision: part.batch.plan.draftRevision };
  });

  // Discard removes the branch but deliberately keeps the edited files and
  // revision. Only a new viewer may ask to restore that missing picture.
  const needsCheck = Effect.fnUntraced(function* (
    threadId: ThreadId,
    revision: number,
    draft: CadDraft,
    checkingSizes = false,
  ) {
    if (
      (draft.revision !== revision && !checkingSizes) ||
      !draft.manifest ||
      draft.workingFilesProblem !== null ||
      (!draft.variableChanges.length && sameJson(draft.baseFeatures, draft.workingFeatures))
    )
      return false;
    const sent = yield* SubscriptionRef.get(yield* open(threadId));
    return (
      !sent ||
      (sent.batch.plan.draftRevision !== revision &&
        sent.batch.plan.draftRevision !== draft.revision) ||
      !isFrom(sent, draft.manifest.source)
    );
  });

  const preview = Effect.fn("CadBatches.preview")(function* (
    threadId: ThreadId,
    part: SavedBatch,
    scheduled: boolean,
    /** Nobody was told that it runs, because a card was open. Then it only looks for a finished picture. */
    isUnannounced: boolean,
  ) {
    const { documentId } = part.batch.plan.source;
    const mayNotRun = Effect.suspend(() =>
      isUnannounced ? Effect.succeed(true) : isSending(documentId),
    );
    const current = yield* mirror.readDraft({ threadId });
    if (
      current.revision !== part.batch.plan.draftRevision ||
      current.workingFilesProblem !== null ||
      !current.manifest ||
      !isFrom(part, current.manifest.source)
    )
      return null;
    if (scheduled && !(yield* needsCheck(threadId, current.revision, current))) return null;
    const old = yield* readPreview(documentId);
    let replacement: SavedBatch | null = null;
    const kept = old && (yield* keptPreview(threadId, part, old.saved));
    if (kept) {
      lastUse.set(documentId, yield* Clock.currentTimeMillis);
      return kept;
    }
    if (old) {
      // A cache hit is local, but replacing an old preview can delete its workspace.
      if (yield* mayNotRun) return "sending" as const;
      if (old.threadId === threadId) replacement = onPreviousBranch(old.saved, part);
      if (
        replacement &&
        (yield* old.onshape.microversion(old.mainId).pipe(Effect.orElseSucceed(() => null))) !==
          replacement.batch.checkedAgainst
      )
        replacement = null;
      if (!replacement) yield* retireOrLeave(old);
    }
    const { source } = current.manifest;
    // Send publishes under actions. Make the last look and registration one
    // decision with it, then release actions before saving or going to Onshape.
    const drawing = yield* actions.withLock(
      threadId,
      Effect.gen(function* () {
        const latest = yield* mirror.readDraft({ threadId });
        if (
          latest.revision !== current.revision ||
          latest.workingFilesProblem !== null ||
          !latest.manifest ||
          latest.manifest.accountId !== part.accountId ||
          latest.manifest.apiVersion !== part.apiVersion ||
          !isFrom(part, latest.manifest.source)
        )
          return null;
        const sent = yield* SubscriptionRef.get(yield* open(threadId));
        // Discard can finish during the typing delay or while this preview waits for Send.
        if (refusedCheck(sent, part)) return null;
        if (sent && isFrom(sent, source) && sent.batch.plan.draftRevision === current.revision) {
          if (scheduled) return null;
          if (sent.batch.state._tag !== "discarded") return { sent: sent.batch.batchId };
        }
        if (yield* mayNotRun) return "sending" as const;
        const next = withState(
          {
            ...withEarlierTabs(replacement ?? part, sent),
            previewThread: threadId,
          },
          { _tag: "applying", appliedOperations: 0 },
        );
        const job = jobFor(
          threadId,
          yield* SubscriptionRef.make<SavedBatch | null>(null),
          next,
          previewFile(documentId),
          yield* Deferred.make<void>(),
        );
        const active: Drawing = {
          job,
          scheduled,
          joining: yield* Deferred.make<Job>(),
          finished: yield* Deferred.make<boolean>(),
        };
        drawingNow.set(documentId, active);
        // A click in another chat may have looked for running checks just before this one was there.
        if (yield* isSending(documentId)) {
          drawingNow.delete(documentId);
          yield* Deferred.succeed(active.finished, false);
          return "sending" as const;
        }
        return active;
      }),
    );
    if (!drawing || drawing === "sending" || "sent" in drawing) return drawing;
    const { job } = drawing;
    return yield* Effect.gen(function* () {
      yield* job.set(job.saved);
      const start = yield* Clock.currentTimeMillis;
      if (!job.obsolete || !(yield* Deferred.isDone(job.obsolete)))
        yield* settle(job, applyBatch(job, 0));
      let result = previewResult(job.saved);
      if (result._tag === "failed" && drawing.partial && !drawing.release) {
        // The refusal is final even while the picture downloads. A click or a new
        // revision can leave the download behind without waiting for it.
        if (quietRevision(threadId) !== result.draftRevision) {
          if (panels.has(threadId)) yield* remember(threadId, result);
          for (const panel of panels.get(threadId)?.keys() ?? [])
            yield* SubscriptionRef.set(panel, result);
        }
        const read = yield* Effect.race(
          Fiber.await(drawing.partial.faces),
          Deferred.await(drawing.joining).pipe(Effect.as(null)),
        );
        if (read?._tag === "Success" && read.value)
          result = {
            ...result,
            partial: {
              _tag: "partial",
              draftRevision: result.draftRevision,
              batchId: job.saved.batch.batchId,
              modelId: read.value.modelId,
              omitted: drawing.partial.omitted,
              featureIds: job.saved.batch.featureIds,
            },
          };
      }
      const end = yield* Clock.currentTimeMillis;
      drawingNow.delete(documentId);
      // A superseded preview was never claimed by Send. Retire it under the
      // document lock once its last write is recorded, before caching a result.
      // One that was already done when the click came is as good as any other.
      const isDone = drawing.madeWay && (result._tag === "ready" || result._tag === "failed");
      if (!isDone && (yield* mustStop(job))) {
        if (job.saved.creatingBranch) yield* movePreview(job, "pending");
        else yield* retireOrLeave(job);
        return drawing.madeWay ? ("sending" as const) : null;
      }
      lastUse.set(documentId, end);
      if (result._tag === "ready")
        previewSeconds.set(
          partKey(part.batch.plan.source),
          Math.max(1, Math.round((end - start) / 1000)),
        );
      yield* Deferred.succeed(drawing.finished, true);
      if (drawing.release && !(yield* Deferred.await(drawing.release))) {
        // Send retired the file, but the verified refusal still belongs to this edit.
        if (drawing.partial && result._tag === "failed") return Struct.omit(result, ["partial"]);
        return {
          _tag: "unavailable",
          reason: "unknown",
          draftRevision: current.revision,
        } satisfies CadDraftPreview;
      }
      if (drawing.pending) {
        const { batch } = job.saved;
        const read = yield* Fiber.await(drawing.pending.faces);
        const model = read._tag === "Success" ? read.value : null;
        if (
          model &&
          (yield* models.keepPreview({ threadId, batchId: batch.batchId, modelId: model.modelId }))
        )
          return {
            _tag: "ready",
            draftRevision: batch.plan.draftRevision,
            batchId: batch.batchId,
            featureIds: batch.featureIds,
            microversionId: drawing.pending.microversionId,
            modelId: model.modelId,
            ...(model.identities && { partIds: model.partIds }),
          } satisfies BranchPreview;
      }
      return result;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          drawing.early?.list?.interruptUnsafe();
          drawing.reads?.users.interruptUnsafe();
          drawingNow.delete(documentId);
        }),
      ),
      Effect.ensuring(Deferred.succeed(drawing.finished, false)),
    );
  });

  // Observe the actual check for both a local rebuild gap and an assembly placement gap.
  // A mesh displayed by Send isn't a verdict, and the panel may hide an unavailable result.
  const observed = new Map<ThreadId, SubscriptionRef.SubscriptionRef<CadDraftPreview | null>>();
  const observationFor = Effect.fnUntraced(function* (threadId: ThreadId) {
    const prior = observed.get(threadId);
    if (prior) return prior;
    const ref = yield* SubscriptionRef.make<CadDraftPreview | null>(null);
    observed.set(threadId, ref);
    return ref;
  });
  const comparisons = yield* FiberMap.make<ThreadId>();
  const remember = Effect.fnUntraced(function* (threadId: ThreadId, answer: BranchPreview) {
    const refusal = refusalOf(answer);
    if (refusal && (lastRefusal.get(threadId)?.draftRevision ?? -1) < refusal.draftRevision)
      lastRefusal.set(threadId, refusal);
    const ref = observed.get(threadId);
    if (!ref) return;
    const prior = yield* SubscriptionRef.getAndUpdate(ref, (old) =>
      old && old.draftRevision > answer.draftRevision ? old : answer,
    );
    // Only a finished branch check (or a validated saved preview) is evidence.
    // The picture displayed early by Send never enters this path.
    if (
      answer._tag !== "ready" ||
      answer.checking ||
      !answer.microversionId ||
      (prior && prior.draftRevision > answer.draftRevision)
    )
      return;
    if (
      prior?._tag === "ready" &&
      prior.draftRevision === answer.draftRevision &&
      prior.modelId === answer.modelId &&
      FiberMap.hasUnsafe(comparisons, threadId)
    )
      return;
    yield* FiberMap.run(
      comparisons,
      threadId,
      compare(threadId, answer).pipe(
        Effect.timeoutOrElse({ duration: SHAPE_TIMEOUT, orElse: () => Effect.void }),
      ),
    );
  });

  // A part or assembly that needs a fallback keeps its local output while
  // following the existing check. Closing the view cannot cancel it.
  const quietFallback = Effect.fnUntraced(function* (threadId: ThreadId, draftRevision: number) {
    const answer = Effect.gen(function* () {
      const ref = observed.get(threadId);
      const value = ref && (yield* SubscriptionRef.get(ref));
      if (value?.draftRevision !== draftRevision) return null;
      if (value._tag === "ready" && !(yield* readable(threadId, value))) return "missing" as const;
      if (value._tag === "unavailable") {
        const watching = panels.get(threadId);
        if (watching && ![...watching.values()].includes(value)) return null;
        return "missing" as const;
      }
      return value._tag === "ready" || value._tag === "failed" ? value : null;
    });
    // Only a later viewer can retry after sign-in or Back to draft. A listener
    // already following a check must never start another on its completion.
    if (!FiberMap.hasUnsafe(quietChecks, threadId)) {
      const prior = yield* answer;
      if (prior !== "missing") return Stream.make(prior);
      if (quietRevision(threadId) !== draftRevision) return Stream.make(null);
      yield* FiberMap.run(
        quietChecks,
        threadId,
        previewFor(threadId, draftRevision, true, "retry").pipe(Stream.runDrain),
        { onlyIfMissing: true },
      );
    }
    const check = yield* FiberMap.get(quietChecks, threadId);
    const done = Option.isSome(check) ? Fiber.await(check.value) : Effect.void;
    const final = Stream.fromEffect(
      Effect.gen(function* () {
        yield* done;
        const result = yield* answer;
        return result === "missing" ? null : result;
      }),
    );
    if (Option.isNone(check) || quietRevision(threadId) !== draftRevision) return final;
    // A late viewer can still catch the mesh while the feature list is in flight.
    const early = yield* Effect.race(
      Deferred.await(pictureFor(check.value)),
      Effect.as(done, null),
    );
    return early &&
      early.draftRevision === draftRevision &&
      quietRevision(threadId) === draftRevision
      ? final.pipe(Stream.prepend([early]))
      : final;
  });

  // An immediate feature bypasses both the status debounce and the local typing
  // delay. Preserve both before opening a preview or retiring a reusable one.
  const waitForSavedEdit = Effect.fnUntraced(function* (
    threadId: ThreadId,
    revision: number,
    action: "preview" | "supersede",
  ) {
    const { immediateFeature, immediateSize } = yield* rebuilds.current({ threadId });
    if (immediateFeature === revision) yield* Effect.sleep(CadMirror.STATUS_DEBOUNCE);
    else if (action !== "preview" || immediateSize !== revision) return;
    yield* Effect.sleep(CadLocalRebuilds.SETTLE_TIME);
  });

  const previewFor = (
    threadId: ThreadId,
    draftRevision: number,
    early = false,
    quiet?: "timer" | "retry",
  ): Stream.Stream<BranchPreview | null> => {
    const unavailable: CadDraftPreview = { _tag: "unavailable", draftRevision, reason: "unknown" };
    const start = Effect.gen(function* () {
      const draft = yield* mirror.readDraft({ threadId });
      if (
        draft.revision !== draftRevision ||
        draft.workingFilesProblem !== null ||
        misleadingProblem(draft.baseFeatures, draft.workingFeatures) !== null
      )
        return Stream.make(null);
      const { manifest } = draft;
      if (!manifest)
        return Stream.make({ _tag: "unavailable", draftRevision, reason: "no-target" });
      const prior = observed.get(threadId);
      const known = prior && (yield* SubscriptionRef.get(prior));
      if (known?._tag === "failed" && known.draftRevision === draftRevision && refusalOf(known))
        return Stream.make(known);
      if (!quiet && quietRevision(threadId) === draftRevision)
        return Stream.make(null).pipe(
          Stream.concat(Stream.unwrap(quietFallback(threadId, draftRevision))),
        );
      const part = yield* documentSnapshot(threadId, { ...draft, manifest });
      if (part.batch.plan.operations.length === 0 && !part.batch.plan.variableChanges?.length)
        return Stream.make(null);
      if (!isOfThisApp(part)) return Stream.make(unavailable);
      // The panel follows the saved refusal directly. Don't even open an old preview workspace.
      if (refusedCheck(yield* SubscriptionRef.get(yield* open(threadId)), part))
        return Stream.make(null);
      const isWaiting = (yield* openCard(manifest.source.documentId)) !== null;
      const work = Effect.gen(function* () {
        if (!early) yield* Effect.sleep("650 millis");
        yield* waitForSavedEdit(threadId, draftRevision, "preview");
        // The save can be registered after the local worker starts its stream.
        if (!quiet && quietRevision(threadId) === draftRevision) return "quiet" as const;
        // It has not been announced as building, so it begins again now that it may run.
        if (isWaiting && !(yield* openCard(manifest.source.documentId))) return "card" as const;
        // Wait for sign-in outside the workspace lock. Local pictures never wait for it.
        const session = Option.getOrNull(yield* Stream.runHead(bridge.session));
        if (session?._tag === "signed-out") {
          // Undo can restore the same shared sizes without another sign-in.
          const kept = yield* reopenPreview(threadId);
          return kept?.draftRevision === draftRevision ? kept : unavailable;
        }
        // Cancelling a listener must never interrupt a write between Onshape's reply and our
        // record of it. Queued jobs re-read the revision under the lock before doing anything.
        const attempt = (part: SavedBatch) =>
          Effect.forkIn(
            previews.withLock(
              manifest.source.documentId,
              preview(threadId, part, quiet === "timer", isWaiting),
            ),
            scope,
          ).pipe(Effect.flatMap(Fiber.join));
        let result = yield* attempt(part);
        while (result === "sending") {
          // Wait outside both locks. A refresh or another edit may replace this revision.
          yield* awaitTurn(manifest.source.documentId);
          // The card can have closed meanwhile. The check begins again all the same, and says that it runs.
          if (isWaiting || (yield* openCard(manifest.source.documentId))) return "card" as const;
          // The branch of a check that was stopped may still be there, under the name and in the record of its id.
          const batchId = CadBatchId.make(yield* random.uuidV4().pipe(Effect.orDie));
          result = yield* attempt({ ...part, batch: { ...part.batch, batchId } });
        }
        let answer: BranchPreview | null;
        if (result && "sent" in result) {
          // Send won the race with the local worker. Follow its check outside the
          // preview lock, without asking Onshape to build this draft a second time.
          const sent = yield* SubscriptionRef.changes(yield* open(threadId)).pipe(
            Stream.filter(
              (saved) =>
                saved?.batch.batchId !== result.sent ||
                (saved.batch.state._tag !== "applying" && saved.batch.state._tag !== "checking"),
            ),
            Stream.runHead,
            Effect.map(Option.getOrNull),
          );
          if (
            sent?.batch.batchId !== result.sent ||
            !sent.checked?.modelId ||
            sent.batch.checkedAgainst !== manifest.source.microversionId ||
            sent.batch.plan.otherParts?.length ||
            !samePreviewInputs(sent, {
              ...part,
              ...(sent.earlierFeatureIds && { earlierFeatureIds: sent.earlierFeatureIds }),
            })
          )
            return null;
          const checked = previewResult(sent);
          answer = checked._tag === "ready" ? checked : null;
        } else answer = result;
        if (answer === null || (yield* mirror.readDraft({ threadId })).revision !== draftRevision)
          return null;
        return answer;
      }).pipe(Effect.orElseSucceed(() => unavailable));
      // Nothing is being checked meanwhile, and nobody should wait for it.
      const afterCard = Stream.unwrap(
        awaitCards(manifest.source.documentId).pipe(
          Effect.andThen(Effect.suspend(() => previewStream)),
        ),
      );
      const notYet = Effect.gen(function* () {
        const ref = observed.get(threadId);
        if (ref)
          yield* SubscriptionRef.update(ref, (old) =>
            old?._tag === "building" && old.draftRevision === draftRevision ? null : old,
          );
        return null;
      });
      const later = isWaiting
        ? afterCard
        : Stream.fromEffect(notYet).pipe(Stream.concat(afterCard));
      const estimateSeconds = previewSeconds.get(partKey(manifest.source));
      // A finished picture still comes while a card is open.
      const first: Stream.Stream<BranchPreview | null> = isWaiting
        ? Stream.fromEffect(notYet)
        : Stream.make({
            _tag: "building",
            draftRevision,
            ...(estimateSeconds && { estimateSeconds }),
          });
      return first.pipe(
        Stream.concat(
          Stream.fromEffect(work).pipe(
            Stream.flatMap((result) =>
              result === "quiet"
                ? Stream.unwrap(quietFallback(threadId, draftRevision))
                : result === "card"
                  ? later
                  : Stream.make(result),
            ),
          ),
        ),
      );
    });
    const previewStream: Effect.Effect<Stream.Stream<BranchPreview | null>> = start.pipe(
      Effect.orElseSucceed(() => Stream.make(unavailable)),
    );
    return Stream.unwrap(previewStream).pipe(
      Stream.tap((answer) => {
        if (quiet) {
          if (answer?._tag === "ready" || answer?._tag === "unavailable")
            return remember(threadId, answer);
          if (answer?._tag !== "failed") return Effect.void;
          const problems = answer.problems.filter(confirmed);
          if (!problems.length) {
            // The check reached Onshape. An inconclusive feature state ends
            // recovery too, without turning it into a refusal.
            const ref = observed.get(threadId);
            return ref
              ? SubscriptionRef.update(ref, (old) =>
                  old?.draftRevision === draftRevision ? null : old,
                )
              : Effect.void;
          }
          const failed = { ...answer, problems };
          return Effect.gen(function* () {
            yield* remember(threadId, failed);
            for (const panel of panels.get(threadId)?.keys() ?? [])
              yield* SubscriptionRef.set(panel, failed);
          });
        }
        if (quietRevision(threadId) === draftRevision) return Effect.void;
        if (answer) return remember(threadId, answer);
        const ref = observed.get(threadId);
        if (!ref) return Effect.void;
        // A saved refusal is delivered separately. Only end an outstanding request.
        return SubscriptionRef.update(ref, (old) =>
          old?._tag === "building" && old.draftRevision === draftRevision ? unavailable : old,
        );
      }),
    );
  };

  const coversEdit = ({ stop, partly }: CadLocalResult) =>
    !stop ||
    (partly &&
      !partly.bodyPreview &&
      partly.level !== "probable" &&
      !partly.doubtful.length &&
      !partly.leftOut.length &&
      !partly.missesParts);

  // Undo can reach disk before the rebuild notification while we wait for the
  // workspace list or write history. Check again before starting the next phase.
  const obsoletePreview = Effect.fnUntraced(function* (job: Job, only?: "scheduled") {
    if (!job.obsolete) return false;
    const active = drawingNow.get(job.saved.batch.plan.source.documentId);
    if (active?.job === job && !active.release && (!only || active.scheduled))
      yield* supersede(active);
    return yield* Deferred.isDone(job.obsolete);
  });

  const stopDrawing = Effect.fnUntraced(function* (drawing: Drawing) {
    const { job } = drawing;
    const { documentId } = job.saved.batch.plan.source;
    // A click may have claimed the drawing while we read the draft.
    if (drawing.release || drawingNow.get(documentId) !== drawing || !job.obsolete) return;
    drawingNow.delete(documentId);
    yield* Deferred.succeed(job.obsolete, undefined);
  });

  /**
   * A click goes first: a check that it does not take over ends before its next write. The call that is
   * running can't be taken back. Those of other documents too, because the desktop has one queue for all.
   */
  const makeWay = Effect.suspend(() =>
    Effect.forEach(
      [...drawingNow.values()].filter(({ release }) => !release),
      (drawing) => {
        drawing.madeWay = true;
        return stopDrawing(drawing);
      },
      { discard: true },
    ),
  );

  const supersede = Effect.fn("CadBatches.supersede")(function* (
    drawing: Drawing,
    trigger?: number | "schedule",
  ) {
    const { job } = drawing;
    const read = mirror.readDraft({ threadId: job.threadId });
    const current = drawing.scheduled
      ? yield* read.pipe(Effect.orElseSucceed(() => null))
      : yield* read;
    if (!current) return yield* stopDrawing(drawing);
    const { draftRevision } = job.saved.batch.plan;
    const edit = quietEdits.get(job.threadId);
    const manualSize =
      current.variableChanges.length > 0 &&
      (edit?.revision !== current.revision || edit.origin === "manual");
    if (drawing.scheduled) {
      // Only after the size write is proven can a manual edit and Undo
      // restore the same inputs under a different revision.
      const checkingSizes = !!drawing.reads && manualSize;
      if (
        !current.manifest ||
        current.manifest.accountId !== job.saved.accountId ||
        current.manifest.apiVersion !== job.saved.apiVersion ||
        !isFrom(job.saved, current.manifest.source) ||
        !(yield* needsCheck(job.threadId, draftRevision, current, checkingSizes))
      )
        return yield* stopDrawing(drawing);
    }
    if (current.revision === draftRevision) return;
    // Scheduling a local comparison must not cut short the panel's Undo
    // delay for a written size. Undo to an empty draft still cancels now.
    if (trigger === "schedule" && drawing.reads && manualSize) return;
    if (typeof trigger === "number" && current.revision !== trigger) return;
    if (current.manifest && !current.workingFilesProblem && current.variableChanges.length) {
      const part = yield* documentSnapshot(job.threadId, {
        ...current,
        manifest: current.manifest,
      });
      const sent = yield* SubscriptionRef.get(yield* open(job.threadId));
      if (samePreviewInputs(job.saved, withEarlierTabs(part, sent))) return;
    }
    yield* stopDrawing(drawing);
  });

  // On reopening, read the kept picture before the local worker's typing delay.
  const reopenPreview = Effect.fnUntraced(function* (threadId: ThreadId) {
    const draft = yield* mirror.readDraft({ threadId });
    const { manifest } = draft;
    if (
      !manifest ||
      draft.workingFilesProblem ||
      misleadingProblem(draft.baseFeatures, draft.workingFeatures) !== null
    )
      return null;
    // Cleanup can be awaiting Onshape or moving the record while the chat opens.
    // Read only finished pictures, without waiting for the workspace lock.
    const active = yield* load(previewFile(manifest.source.documentId)).pipe(
      Effect.orElseSucceed(() => null),
    );
    const old =
      active?.previewThread === threadId && active.picture
        ? active
        : yield* load(pictureFile(threadId));
    if (!old?.picture || old.batch.state._tag !== "draft") return null;
    const kept = yield* keptPreview(
      threadId,
      yield* documentSnapshot(threadId, { ...draft, manifest }),
      old,
    );
    if (kept && old === active)
      lastUse.set(manifest.source.documentId, yield* Clock.currentTimeMillis);
    return kept;
  });

  const previewStatus: CadBatches["Service"]["previewStatus"] = ({ threadId }, local) => {
    const ref = observed.get(threadId);
    if (!ref) return Stream.make(null);
    return SubscriptionRef.changes(ref).pipe(
      Stream.mapEffect((answer) => {
        if (answer?._tag === "unavailable" && quietRevision(threadId) === answer.draftRevision)
          return Effect.succeed(null);
        // The same local result wakes both the agent and the panel. The panel may still be
        // gathering the document's edits before it announces the preview.
        const expecting =
          local &&
          quietRevision(threadId) !== local.draftRevision &&
          !coversEdit(local) &&
          panels.has(threadId);
        if (!answer && !expecting) return Effect.succeed(null);
        return Effect.gen(function* () {
          const draft = yield* mirror.readDraft({ threadId });
          if (draft.workingFilesProblem) return null;
          const documentId = draft.manifest?.source.documentId;
          const isWaiting = documentId !== undefined && (yield* openCard(documentId)) !== null;
          if (draft.revision === answer?.draftRevision)
            return isWaiting && answer._tag === "building" ? null : answer;
          if (
            expecting &&
            !isWaiting &&
            local.draftRevision === draft.revision &&
            (!sameJson(draft.baseFeatures, draft.workingFeatures) ||
              draft.variableChanges.length ||
              draft.otherParts?.length) &&
            misleadingProblem(draft.baseFeatures, draft.workingFeatures) === null
          )
            return { _tag: "building", draftRevision: draft.revision } satisfies CadDraftPreview;
          return null;
        }).pipe(Effect.orElseSucceed(() => null));
      }),
    );
  };

  const confirmed = (problem: CadFeatureProblem) =>
    !problem.brokenBefore && problem.status === "ERROR";
  const refusalOf = (preview?: CadDraftPreview | null): CadDraftVerdict | null => {
    if (preview?._tag !== "failed") return null;
    const causes = preview.problems
      .filter(confirmed)
      .map((problem) => ({ _tag: "failed" as const, problem }));
    return causes.length
      ? { _tag: "disagrees", draftRevision: preview.draftRevision, causes }
      : null;
  };

  const verdicts = new Map<ThreadId, SubscriptionRef.SubscriptionRef<CadDraftVerdict | null>>();
  const verdictFor = Effect.fnUntraced(function* (threadId: ThreadId) {
    const current = verdicts.get(threadId);
    if (current) return current;
    const ref = yield* SubscriptionRef.make<CadDraftVerdict | null>(null);
    verdicts.set(threadId, ref);
    return ref;
  });
  const matchesDrawing = (
    verdict: CadDraftVerdict,
    { rebuilding, result }: Pick<CadLocalRebuild, "rebuilding" | "result">,
    preview: CadDraftPreview | null | undefined,
  ) =>
    verdict.models &&
    rebuilding === null &&
    preview?._tag === "ready" &&
    !preview.checking &&
    verdict.draftRevision === preview.draftRevision &&
    verdict.draftRevision === result?.draftRevision &&
    verdict.models.localModelId === (result.partly?.modelId ?? result.modelId) &&
    verdict.models.onshapeModelId === preview.modelId;
  const stillShown = Effect.fnUntraced(function* (threadId: ThreadId, verdict: CadDraftVerdict) {
    const status = observed.get(threadId);
    return (
      status &&
      matchesDrawing(
        verdict,
        yield* rebuilds.current({ threadId }),
        yield* SubscriptionRef.get(status),
      )
    );
  });
  const currentVerdict: CadBatches["Service"]["currentVerdict"] = Effect.fnUntraced(function* ({
    threadId,
    draftRevision,
  }) {
    const refusal = lastRefusal.get(threadId);
    const ref = verdicts.get(threadId);
    const geometry = ref && (yield* SubscriptionRef.get(ref));
    if (!refusal && !geometry) return null;
    // A tool may explicitly ask about the edit that preceded its own save.
    const revision =
      draftRevision ??
      (yield* mirror.readDraft({ threadId }).pipe(
        Effect.map((draft) => (draft.workingFilesProblem ? undefined : draft.revision)),
        Effect.orElseSucceed(() => undefined),
      ));
    if (refusal && refusal.draftRevision === revision) return refusal;
    if (!geometry || geometry.draftRevision !== revision) return null;
    return draftRevision !== undefined || (yield* stillShown(threadId, geometry)) ? geometry : null;
  });

  const compare = Effect.fnUntraced(function* (
    threadId: ThreadId,
    preview: Extract<BranchPreview, { _tag: "ready" }>,
  ) {
    const ref = yield* verdictFor(threadId);
    const known = yield* SubscriptionRef.get(ref);
    if (known && known.draftRevision >= preview.draftRevision) return;
    // Onshape may finish first. Observe the worker without opening a viewer
    // or scheduling another local rebuild, even when all viewers have closed.
    const verdict = Option.getOrNull(
      yield* rebuilds.watch({ threadId }, "observe").pipe(
        Stream.takeWhile(
          ({ rebuilding, result }) =>
            (rebuilding ?? result?.draftRevision ?? -1) <= preview.draftRevision,
        ),
        Stream.filterMap(({ rebuilding, result }) =>
          rebuilding === null &&
          result?.draftRevision === preview.draftRevision &&
          !result.referencePending &&
          (result.partly || (!result.stop && result.modelId))
            ? Result.succeed(result)
            : Result.fail(undefined),
        ),
        // Retry an inconclusive comparison once on a later worker update.
        Stream.take(2),
        Stream.mapEffect((result) => rebuilds.compareDraft({ threadId, result, preview })),
        Stream.filter((answer) => answer !== null),
        Stream.runHead,
      ),
    );
    if (!verdict?.models) return;
    const draft = yield* mirror.readDraft({ threadId }).pipe(Effect.orElseSucceed(() => null));
    if (draft?.revision !== verdict.draftRevision || draft.workingFilesProblem) return;
    if (!(yield* stillShown(threadId, verdict))) return;
    yield* SubscriptionRef.update(ref, (old) =>
      old && old.draftRevision >= verdict.draftRevision ? old : verdict,
    );
  });

  const watchDraft: CadBatches["Service"]["watchDraft"] = ({ threadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const geometry = yield* verdictFor(threadId);
        const kept = yield* reopenPreview(threadId).pipe(Effect.orElseSucceed(() => null));
        const status = yield* observationFor(threadId);
        const panel = yield* SubscriptionRef.make<BranchPreview | null>(kept);
        const watching: OpenPanels = panels.get(threadId) ?? new Map();
        panels.set(threadId, watching);
        watching.set(panel, null);
        const prior = yield* SubscriptionRef.get(status);
        if (prior?._tag === "unavailable") watching.set(panel, prior);
        if (
          prior?._tag === "failed" &&
          refusalOf(prior) &&
          (!kept || kept.draftRevision <= prior.draftRevision)
        )
          yield* SubscriptionRef.set(panel, prior);
        else if (kept) yield* remember(threadId, kept);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            watching.delete(panel);
            if (watching.size !== 0) return;
            panels.delete(threadId);
            // Retain the failure for the next tool even if the user closes the panel.
            yield* SubscriptionRef.update(status, (answer) =>
              answer?._tag === "building" ? null : answer,
            );
            if (
              !(yield* SubscriptionRef.get(status)) &&
              !panels.has(threadId) &&
              !FiberMap.hasUnsafe(quietChecks, threadId)
            )
              observed.delete(threadId);
          }),
        );
        const [updates, triggers] = yield* rebuilds
          .watch({ threadId })
          .pipe(Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }));
        const pictures = triggers.pipe(
          Stream.tap(({ rebuilding, result }) =>
            Effect.gen(function* () {
              const revision = rebuilding ?? result?.draftRevision;
              if (revision === undefined) return;
              yield* SubscriptionRef.update(status, (answer) =>
                answer && answer.draftRevision < revision ? null : answer,
              );
              // Stop before the next write. Only reads can wait for Undo.
              for (const drawing of drawingNow.values()) {
                const { job, release } = drawing;
                if (
                  !job.obsolete ||
                  release ||
                  job.threadId !== threadId ||
                  revision <= job.saved.batch.plan.draftRevision
                )
                  continue;
                if (job.saved.batch.state._tag === "checking") {
                  // A shared size can already be visible while its feature list
                  // is pending. Give Undo time to restore it without a new branch.
                  const grace = drawing.reads ? "3 seconds" : "650 millis";
                  const check = waitForSavedEdit(threadId, revision, "supersede").pipe(
                    Effect.andThen(supersede(drawing, revision)),
                    Effect.delay(grace),
                    logOnly("Could not compare a changed preview"),
                  );
                  yield* Effect.forkIn(check, scope);
                  continue;
                }
                yield* stopDrawing(drawing);
              }
            }),
          ),
          // Let typing settle. Give a cold comparison longer to finish locally.
          Stream.switchMap((state) =>
            state.original && state.rebuilding !== null
              ? Stream.fromEffect(
                  Effect.as(
                    Effect.sleep(state.original === "unknown" ? "3 seconds" : "650 millis"),
                    { afterGrace: state.rebuilding },
                  ),
                ).pipe(Stream.prepend([state]))
              : Stream.make(state),
          ),
          Stream.scan(
            (): { revision: number; early: boolean; covered?: boolean } | null => null,
            (active, event) => {
              if ("afterGrace" in event)
                return active?.revision === event.afterGrace
                  ? active
                  : { revision: event.afterGrace, early: true };
              const { rebuilding, result } = event;
              // A late result or a restart when the original mesh arrives must not
              // interrupt a preview of this same edit, even when the local shape is complete.
              if (active && active.revision === (rebuilding ?? result?.draftRevision))
                return active;
              if (rebuilding !== null || !result) return null;
              return {
                revision: result.draftRevision,
                early: false,
                covered: !!coversEdit(result),
              };
            },
          ),
          Stream.drop(1),
          Stream.changes,
          Stream.switchMap((request) => {
            if (!request || request.revision === kept?.draftRevision) return Stream.make(null);
            const { revision, early, covered } = request;
            if (!covered || quietRevision(threadId) === revision)
              return previewFor(threadId, revision, early);
            // A manual edit fully drawn here needs the same quiet check as an
            // agent edit. Give a transient viewer time to close before scheduling it.
            return Stream.fromEffect(
              waitForSavedEdit(threadId, revision, "supersede").pipe(
                Effect.andThen(scheduleCheck(threadId, revision, "manual")),
                Effect.delay("650 millis"),
              ),
            ).pipe(
              Stream.flatMap(() => previewFor(threadId, revision)),
              Stream.prepend([null]),
            );
          }),
        );
        // A listener already open when the user goes back may never get another local rebuild.
        const refusals = Stream.unwrap(
          open(threadId).pipe(Effect.map(SubscriptionRef.changes)),
        ).pipe(
          Stream.catch(() => Stream.make(null)),
          Stream.map((saved) => (saved?.refusal ? saved : null)),
          Stream.changes,
          Stream.mapEffect((saved) =>
            Effect.gen(function* () {
              if (!saved) return null;
              const draft = yield* mirror.readDraft({ threadId });
              if (!draft.manifest || draft.workingFilesProblem) return null;
              return refusedCheck(
                saved,
                yield* documentSnapshot(threadId, { ...draft, manifest: draft.manifest }),
              );
            }).pipe(Effect.orElseSucceed(() => null)),
          ),
          Stream.tap((refused) => (refused ? remember(threadId, refused) : Effect.void)),
        );
        const states = Stream.zipLatestAll(
          updates,
          pictures,
          SubscriptionRef.changes(panel),
          refusals,
        ).pipe(
          Stream.map(([{ rebuilding, result, picture, partPicture }, preview, sent, refused]) => {
            if (kept && !refused && sent === kept && rebuilding === null && !result)
              return { rebuilding: kept.draftRevision, result, preview: kept };
            const local = {
              rebuilding,
              result,
              ...(partPicture && {
                partPicture: {
                  source: partPicture.source,
                  result: partPicture.result,
                  ...(partPicture.currentBase && { currentBase: true as const }),
                },
              }),
              ...(picture && {
                picture,
                afterSend: {
                  source: picture.source,
                  robot: picture.robot,
                  draftRevision: picture.draftRevision,
                  modelId: picture.modelId,
                  baseModelId: picture.baseModelId,
                },
              }),
            };
            const revision = rebuilding ?? result?.draftRevision;
            if (refused && refused.draftRevision === revision) {
              // Back to draft can report the same failure as the drawing still on screen.
              const matches =
                preview?._tag === "failed" &&
                preview.partial &&
                sameJson(Struct.omit(preview, ["partial"]), refused);
              return { ...local, preview: matches ? preview : refused };
            }
            const shown =
              sent && sent.draftRevision === revision && (!preview || preview._tag === "building")
                ? sent
                : preview;
            if (!shown || shown.draftRevision !== revision) return local;
            if (
              shown._tag === "ready" &&
              shown.checking &&
              quietRevision(threadId) === revision &&
              rebuilding === null &&
              result &&
              coversEdit(result)
            )
              return local;
            // A complete local drawing resolves an unavailable preview, never a feature failure.
            if (shown._tag === "unavailable" && rebuilding === null && result && coversEdit(result))
              return local;
            return { ...local, preview: shown };
          }),
          Stream.map((state: DraftStatus): DraftStatus => {
            const verdict = refusalOf(state.preview);
            return verdict ? { ...state, verdict } : state;
          }),
        );
        return Stream.zipLatestAll(states, SubscriptionRef.changes(geometry)).pipe(
          Stream.map(([state, verdict]) => {
            if (state.verdict || !verdict || !matchesDrawing(verdict, state, state.preview))
              return state;
            return { ...state, verdict };
          }),
        );
      }),
    );

  const quietChecks = yield* FiberMap.make<ThreadId>();
  const scheduleCheck = Effect.fnUntraced(function* (
    threadId: ThreadId,
    draftRevision: number,
    origin: EditOrigin,
  ) {
    const prior = quietEdits.get(threadId);
    if (prior && prior.revision > draftRevision) return;
    if (prior?.revision === draftRevision) {
      // A tool save can arrive after the panel has registered its drawing.
      if (origin === "agent") prior.origin = "agent";
      return;
    }
    quietEdits.set(threadId, { revision: draftRevision, origin });
    yield* FiberMap.run(
      quietChecks,
      threadId,
      Effect.gen(function* () {
        yield* FiberMap.remove(comparisons, threadId);
        for (const drawing of drawingNow.values()) {
          if (drawing.job.threadId === threadId && !drawing.release)
            yield* supersede(drawing, "schedule").pipe(Effect.ignore());
        }
        yield* Effect.sleep("10 seconds");
        const draft = yield* mirror.readDraft({ threadId });
        // Never impersonate a panel. In particular the next tool must not see
        // progress and wait on it, or treat a signed-out check as a refusal.
        yield* observationFor(threadId);
        if (!(yield* needsCheck(threadId, draftRevision, draft))) return;
        yield* previewFor(threadId, draftRevision, true, "timer").pipe(Stream.runDrain);
      }).pipe(Effect.ignore()),
    );
  });

  /** Called only after the click passed the ordinary Send guards. Ownership changes under the
   * same document lock as cleanup. Merge still checks both versions again just before writing. */
  const takePreview = Effect.fn("CadBatches.takePreview")(function* (
    threadId: ThreadId,
    ref: Ref,
    next: SavedBatch,
    drawing?: Drawing,
    startingRows?: Effect.Effect<Effect.Success<ReturnType<typeof readTables>>>,
  ) {
    const { plan } = next.batch;
    const { documentId } = plan.source;
    const job =
      drawing?.job ?? (yield* readPreview(documentId).pipe(Effect.orElseSucceed(() => null)));
    if (!job || job.threadId !== threadId) return null;
    const { previewThread: _, picture, ...saved } = job.saved;
    const { batch, checked } = saved;
    const { branchWorkspaceId, batchId } = batch;
    const pending = drawing?.pending;
    const shown = picture ?? checked;
    const early = drawing?.early;
    const versionShown = early?.microversionId ?? pending?.microversionId ?? shown?.microversionId;
    if (
      !versionShown ||
      (!early && !pending && !shown?.modelId) ||
      !branchWorkspaceId ||
      (pending || early
        ? batch.state._tag !== "checking" || !saved.start || checked !== null
        : picture
          ? batch.state._tag !== "draft" || checked !== null || !saved.start
          : batch.state._tag !== "ready-to-merge") ||
      !isOfThisApp(saved) ||
      !samePreviewInputs(saved, next) ||
      !isAllProven(saved) ||
      batch.checkedAgainst !== plan.source.microversionId
    )
      return null;
    // Writing a table replaces every row. Before Send takes ownership, confirm that
    // even the unchanged rows in a picture's starting table still match Main. On any
    // doubt, let the ordinary Send read its own fresh branch and resolve conflicts.
    if ((early || pending || picture) && saved.tables?.start) {
      const main = yield* (
        startingRows ?? readTables(job, job.mainId).pipe(Effect.orElseSucceed(() => []))
      );
      if (
        main.length !== saved.tables.start.length ||
        !saved.tables.start.every((table, index) => sameRows(table, main[index]!))
      )
        return null;
    }
    const version = (id: OnshapeWorkspaceId) =>
      job.onshape.microversion(id).pipe(Effect.orElseSucceed(() => null));
    const branch = drawing
      ? yield* readVersion(job, branchWorkspaceId).pipe(Effect.orElseSucceed(() => null))
      : yield* version(branchWorkspaceId);
    if (branch && branch !== versionShown) return "branch-changed" as const;
    if (!branch || (yield* version(job.mainId)) !== batch.checkedAgainst) return null;
    // A joined Send has already accepted and saved the click. Later changes
    // to working files cannot replace that click or interrupt its checks.
    if (!drawing) {
      const tabs = yield* mirror.readDocument({ threadId });
      if (
        !matchesSend(next, [partOf(next), ...(next.siblings ?? [])], tabs) ||
        tabs.some((tab) => tab.revision < plan.draftRevision || tab.workingFilesProblem !== null)
      )
        return yield* requestError("draft-changed");
    }
    const kept =
      !!early ||
      !!pending ||
      (!!shown?.modelId &&
        (yield* models.keepPreview({ threadId, batchId, modelId: shown.modelId }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Could not retain the preview for Send.", cause).pipe(
                Effect.as(false),
              ),
          ),
        )));
    if (!kept && (!drawing || !picture)) return null;
    const sent: SavedBatch = {
      ...next,
      ...saved,
      batch: {
        ...batch,
        plan,
        createdAt: next.batch.createdAt,
        state: picture ? { _tag: "checking" } : batch.state,
      },
    };
    const owned = jobFor(threadId, ref, sent);
    // The check runs after the listener relinquishes its reads.
    const joined = drawing && { ...drawing };
    const check =
      picture || pending || early
        ? settle(
            owned,
            Effect.gen(function* () {
              for (const other of otherJobs(owned))
                yield* checkBranch(
                  other,
                  branchWorkspaceId,
                  other.saved.start!,
                  null,
                  true,
                  picture,
                );
              const preview = kept ? picture : undefined;
              yield* checkBranch(
                owned,
                branchWorkspaceId,
                saved.start!,
                pending ?? null,
                false,
                preview,
                early && joined ? { early } : joined,
              );
            }).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (!drawing || !isTakenBack(next)) return yield* error;
                  yield* removeBranches(owned, {
                    onlyUnchanged: true,
                    preview: { microversionId: versionShown },
                  }).pipe(rejected("discard"));
                  if (branchesOf(owned.saved).length) return yield* error;
                  yield* dropModel(owned);
                  yield* owned.setState({ _tag: "discarded", mayBeInMain: false });
                }),
              ),
            ),
          )
        : noteNewIds(threadId, sent);
    const answer = yield* startWork(
      owned,
      sent,
      check.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            joined?.early?.list?.interruptUnsafe();
            joined?.reads?.users.interruptUnsafe();
          }),
        ),
        Effect.andThen(mergeAsAgreed({ threadId, batchId })),
        Effect.andThen(showUnseen({ threadId, batchId })),
      ),
    );
    // The check now owns the scan even if the preview listener goes away.
    if (drawing) {
      delete drawing.reads;
      delete drawing.early;
    }
    lastUse.delete(documentId);
    yield* forgetPreview(job.file).pipe(logOnly("Could not remove the preview record after Send"));
    if (drawing?.release) yield* Deferred.succeed(drawing.release, kept);
    return answer;
  });

  const joinPreview = Effect.fn("CadBatches.joinPreview")(function* (
    threadId: ThreadId,
    ref: Ref,
    next: SavedBatch,
    drawing: Drawing,
  ) {
    if (drawingNow.get(next.batch.plan.source.documentId) !== drawing)
      return yield* startApply(jobFor(threadId, ref, next), next);
    const { batchId } = drawing.job.saved.batch;
    const waiting = withState(
      { ...next, batch: { ...next.batch, batchId } },
      {
        _tag: "applying",
        appliedOperations: 0,
      },
    );
    const job = jobFor(threadId, ref, waiting);
    // Claim synchronously, before the preview can leave the document lock.
    const release = Deferred.makeUnsafe<boolean>();
    drawing.release = release;
    const resume = Effect.gen(function* () {
      yield* Deferred.succeed(drawing.joining, job);
      // The click fixes the base tables. Read Main while the preview finishes,
      // then still check both tips under the document lock before taking it.
      const main = yield* Effect.forkChild(
        readTables(job, job.mainId).pipe(Effect.orElseSucceed(() => [])),
      );
      // On an initial save failure the lock is gone. The file may already
      // belong to another preview. Neither take it nor retire it.
      if (!(yield* Deferred.await(drawing.finished))) {
        if (isTakenBack(waiting))
          return yield* job.setState({ _tag: "discarded", mayBeInMain: false });
        yield* startApply(job, waiting);
        return;
      }
      // Stop withdraws permission to merge. A valid branch still finishes
      // checking and belongs to the card until the user merges or discards it.
      const taken = yield* takePreview(threadId, ref, waiting, drawing, Fiber.join(main));
      if (taken && taken !== "branch-changed") return;
      // The preview was never ours. Retire only proven work. If it failed,
      // apply the frozen click from scratch, never to a half-written workspace.
      // A lost creation reply needs a grace period. The sweep can wait for it.
      if (waiting.agreed) sizeClicks.delete(waiting.agreed);
      const abandoned = drawing.job;
      const remember = Effect.gen(function* () {
        // A second lost reply can prevent even the cleanup read. Keep every
        // known workspace for explicit Discard. Only an unknown creation waits.
        const saved = abandoned.saved;
        const known = branchesOf(saved).filter(
          ({ workspaceId }) => workspaceId !== abandoned.mainId,
        );
        yield* movePreview(abandoned, known.length ? "unverified" : "pending").pipe(
          logOnly("Could not retire a preview after Send"),
        );
        return known.map(({ workspaceId, microversionId }) => ({
          workspaceId,
          microversionId:
            microversionId ?? saved.versionAfter ?? saved.batch.plan.source.microversionId,
          isProven: false,
        }));
      });
      const kept = yield* Effect.gen(function* () {
        if (abandoned.saved.creatingBranch) {
          if (!abandoned.saved.batch.branchWorkspaceId) return yield* remember;
          yield* adoptBranches(abandoned);
        }
        return (yield* retirePreview(abandoned, true)) ?? [];
      }).pipe(Effect.catch(() => remember));
      const { state } = abandoned.saved.batch;
      const changed =
        taken === "branch-changed" ||
        (state._tag === "failed" &&
          state.failure._tag === "stopped" &&
          state.failure.reason === "branch-changed");
      const [branch, ...retiredBranches] = kept;
      if (branch && (isTakenBack(waiting) || changed)) {
        // A lost reply or somebody else's work prevents automatic cleanup.
        // Keep those workspaces visible for explicit Discard, even after restart.
        return yield* job.set(
          withState(
            {
              ...waiting,
              batch: { ...waiting.batch, branchWorkspaceId: branch.workspaceId },
              retiredBranches,
            },
            { _tag: "failed", failure: stopped("branch-changed").failure },
          ),
        );
      }
      if (isTakenBack(waiting))
        return yield* job.setState({ _tag: "discarded", mayBeInMain: false });
      if (changed) return yield* stopped("branch-changed");
      yield* startApply(job, { ...waiting, retiredBranches: kept });
    });
    return yield* startWork(
      job,
      waiting,
      settle(job, resume).pipe(Effect.ensuring(Deferred.succeed(release, false))),
    ).pipe(
      Effect.onError(() => Deferred.succeed(release, false)),
      Effect.uninterruptible,
    );
  });

  const queue = Effect.fn("CadBatches.queue")(function* (input: CadApplyInput) {
    const { threadId, queueAfter, revision, placing, closes, mergesWhenClean, resumeSend } = input;
    if (
      !mergesWhenClean ||
      placing ||
      closes !== undefined ||
      resumeSend !== undefined ||
      revision === undefined
    )
      return yield* requestError("batch-changed");
    const ref = yield* open(threadId);
    const [selected, ...others] = yield* mirror.readDocument({ threadId });
    if (!selected || selected.revision !== revision) return yield* requestError("draft-changed");
    const tabs = [selected, ...others];
    if (
      tabs.some(
        (tab) =>
          tab.workingFilesProblem !== null ||
          misleadingProblem(tab.baseFeatures, tab.workingFeatures) !== null,
      )
    )
      return yield* requestError("invalid-edit");
    // No actions lock here. It can be held while Onshape checks or refreshes the first send.
    return yield* SubscriptionRef.modify(
      ref,
      (saved): [Effect.Effect<CadBatch, CadRequestError>, SavedBatch | null] => {
        if (!saved || saved.batch.batchId !== queueAfter || !acceptsNext(saved))
          return [Effect.fail(requestError("batch-changed")), saved];
        if (saved.queued) return [Effect.fail(requestError("batch-in-progress")), saved];
        if (
          revision <= saved.batch.plan.draftRevision ||
          !matchesSend(saved, [partOf(saved), ...(saved.siblings ?? [])], tabs)
        )
          return [Effect.fail(requestError("draft-changed")), saved];
        const next = { ...saved, queued: { selected, others } };
        return [Effect.succeed(published(next)), next];
      },
    ).pipe(Effect.flatten);
  });

  // A finished preview needs remote checks before Send can take it. Chat can
  // already describe the frozen plan, but only a saved batch is a receipt.
  const checkingClicks = new Map<ThreadId, { previous: SavedBatch | null; plan: SavedBatch }>();

  /** Already under actions. A follow-up uses the frozen click on the new base, never the live tips. */
  const applyNow: (input: CadApplyInput, frozen?: Queued) => Effect.Effect<CadBatch, CadError> =
    Effect.fn("CadBatches.apply")(function* (
      {
        threadId,
        revision,
        placing,
        closes,
        mergesWhenClean,
        resumeSend,
        undoSizeSend,
      }: CadApplyInput,
      frozen?: Queued,
    ) {
      const ref = yield* open(threadId);
      if (resumeSend !== undefined && (revision === undefined || mergesWhenClean))
        return yield* requestError("batch-changed");
      if (revision === undefined && placing === undefined)
        return yield* requestError("nothing-to-apply");
      const [draft, ...others] = frozen
        ? [frozen.selected, ...frozen.others]
        : revision === undefined && placing !== undefined
          ? [yield* openForPlaces(threadId, ref, placing, closes)]
          : yield* mirror.readDocument({ threadId });
      if (!draft) return yield* requestError("no-local-copy");
      if (revision !== undefined && draft.revision !== revision)
        return yield* requestError("draft-changed");
      // The draft leaves out edits the user made to its files, so it is not what they expect to send.
      if (draft.workingFilesProblem !== null) return yield* requestError("invalid-edit");
      if (misleadingProblem(draft.baseFeatures, draft.workingFeatures) !== null)
        return yield* requestError("invalid-edit");
      const { manifest } = draft;
      if (manifest === null) return yield* requestError("not-in-onshape");
      const { source } = manifest;
      if (placing !== undefined && !isSameWorkspace(placing.on, source))
        return yield* requestError("assembly-elsewhere");

      /** Of this click alone, never of the one that began the batch. */
      const yes = mergesWhenClean === true && {
        agreed: { yesId: yield* random.uuidV4().pipe(Effect.orDie), rebuilds: 0 },
      };
      const previous = yield* SubscriptionRef.get(ref);
      if (
        resumeSend !== undefined &&
        (previous?.batch.batchId !== resumeSend ||
          previous.batch.state._tag !== "interrupted" ||
          previous.batch.state.during !== "applying" ||
          previous.agreed === undefined)
      )
        return yield* requestError("batch-changed");
      if (previous !== null) {
        const { state, plan } = previous.batch;
        const sameSource = isFrom(previous, source);
        const isSamePlacing =
          plan.placed?.revision === placing?.revision &&
          sameJson(plan.placed?.on ?? null, placing?.on ?? null);
        const isSameDraft = plan.draftRevision === draft.revision;
        if (isCutOff(state) && sameSource && isSameDraft && isSamePlacing) {
          // Continue or Try again uses the saved inverse. A fresh Send of
          // the draft must never inherit permission to merge that inverse.
          if (
            (undoSizeSend !== undefined || mergesWhenClean) &&
            undoSizeSend !== previous.undoSizeSend
          )
            return yield* requestError("batch-changed");
          const { places } = previous;
          // It goes on with the parts as it has them, which would be of no use if the user has moved them since.
          if (placing !== undefined && places !== undefined) {
            const sent = { threadId, on: placing.on, parts: places.parts };
            if (!(yield* placedSends.areAsTaken(sent)))
              return yield* requestError("places-changed");
          }
          const job = jobFor(threadId, ref, previous);
          // Continue keeps the same Stop token and any prior rebuilds or resync.
          const next = resumeSend === undefined ? { ...withoutYes(previous), ...yes } : previous;
          if (state._tag !== "interrupted") return yield* startApply(job, next);
          return yield* startApply(job, next, yield* lateFor(previous.lostAt));
        }
        if (resumeSend !== undefined) return yield* requestError("batch-changed");
        const landed = isSameDraft ? "already-merged" : "edited-since-merge";
        yield* requireOver(threadId, ref, previous, { sameSource, landed });
        // The draft may hold features that an earlier batch put into main, unseen or after a sync of another
        // tab, and would add them again. The branches are gone by now, so none can land any later.
        const matching = previousTab(previous, source);
        // Only a tab of the last send can prove that send landed. Older ids are
        // checked against the branch by applyBatch before any feature is written.
        if (matching && "batch" in matching && partFeatureIds(matching).length > 0) {
          const made = partFeatureIds(matching);
          const { baseFeatures, workingFeatures } = draft;
          const operations = yield* Effect.fromResult(diffFeatures(baseFeatures, workingFeatures));
          const earlier = {
            earlierFeatureIds: made,
            ...(matching.madeFor && { madeFor: matching.madeFor }),
          };
          const known = new Set(idsOf(baseFeatures));
          const mayAddAgain =
            operations.some(({ _tag }) => _tag === "add-feature") &&
            made.some((id) => !known.has(id));
          // For a failed batch of this version, main has just been asked.
          const isOnlyOne = matching.earlierFeatureIds === undefined;
          const isAsked = state._tag === "failed" && sameSource && isOnlyOne;
          const job = jobAsNow(threadId, ref, matching, manifest);
          const isIn = (main: Features) =>
            addedBefore({ ...earlier, baseFeatures }, operations, main).length > 0;
          // Which of several batches main has, and so whether it has all of the draft, nobody knows.
          if (mayAddAgain && !isAsked && (yield* holdsNew(job, source.microversionId, isIn))) {
            // Else it can be an earlier batch's, made for another part in the same place.
            if (isOnlyOne) yield* job.noteInMain;
            return yield* requestError(isOnlyOne ? landed : "edited-since-merge");
          }
        }
      }

      if (draft.baseFeatures.length === 0) yield* requireWithCopies(threadId, source);
      const undo = undoSizeSend && (yield* readChecks()).get(undoSizeSend);
      if (
        undoSizeSend &&
        (!undo ||
          !undo.features?.length ||
          !mergesWhenClean ||
          placing ||
          closes !== undefined ||
          resumeSend ||
          frozen ||
          !isOfThisApp(manifest) ||
          undo.threadId !== threadId ||
          undo.accountId !== manifest.accountId ||
          !isSamePart(source, undo.source) ||
          [draft, ...others].some(
            (tab) =>
              tab.workingFilesProblem ||
              tab.variableChanges.length ||
              tab.partLooks?.length ||
              !sameJson(tab.baseFeatures, tab.workingFeatures),
          ))
      )
        return yield* requestError("draft-changed");
      const now = yield* asThisAppReadsIt(threadId, {
        ...draft,
        manifest,
        ...(undo && { variableChanges: SizeChecks.inverse(undo) }),
      });
      const part = withEarlierTabs(
        yield* documentSnapshot(threadId, now, revision === now.revision ? others : undefined),
        previous,
      );
      const { operations, variableChanges = [], partLooks = [] } = part.batch.plan;
      if (previous !== null) yield* noteNewIds(threadId, previous);
      const taken =
        placing && (yield* placedSends.take({ threadId, ...placing, draftRevision: now.revision }));

      const count = taken?.parts.length ?? 0;
      const held = taken?.parts.filter(({ hold }) => hold !== undefined).length ?? 0;
      const bodies =
        partLooks.length === 0 ? null : yield* placedSends.draftBodies({ threadId, draft: now });
      const drawn = deletesParts(part.batch.plan)
        ? yield* drawnFor(threadId, part.batch.plan)
        : null;
      const isEmpty =
        !part.siblings?.length &&
        operations.length + variableChanges.length + partLooks.length + count === 0;
      if (isEmpty) return yield* requestError("nothing-to-apply");
      const next: SavedBatch = {
        ...part,
        ...(undoSizeSend && { undoSizeSend }),
        batch: {
          ...part.batch,
          plan: {
            ...part.batch.plan,
            ...(taken &&
              count > 0 && {
                placed: { ...placing, assembly: taken.assembly, count, ...(held > 0 && { held }) },
              }),
          },
        },
        ...(drawn && { drawn }),
        ...(bodies && { looks: { bodies, isSending: false, sent: [] } }),
        ...(taken &&
          count > 0 && {
            places: {
              parts: taken.parts,
              bodies: taken.bodies,
              isWhole: taken.isWhole,
              seen: taken.robot,
              seenAt: taken.robotAt,
              start: null,
              isSending: false,
              inserted: {},
            },
          }),
        ...(previous && {
          earlierPlaces: { ...previous.earlierPlaces, ...previous.places?.inserted },
          earlierNewIds: newIdsOf(previous),
          unsureInserts: previous.unsureInserts ?? [],
          ...(previous.askedAbout && { askedAbout: previous.askedAbout }),
        }),
        ...(yes && {
          agreed: {
            ...yes.agreed,
            isResynced: now.manifest.source.microversionId !== source.microversionId,
          },
        }),
      };
      if (undoSizeSend) return yield* startApply(jobFor(threadId, ref, next), next);
      const drawing = drawingNow.get(source.documentId);
      if (
        next.agreed &&
        !next.agreed.isResynced &&
        next.isRolledToEnd &&
        !next.places &&
        !next.looks &&
        !next.siblings?.length &&
        !operations.length &&
        next.tables?.base.length === 1 &&
        SizeChecks.simpleSizes(next.tables.base[0]!, variableChanges) &&
        !refusedCheck(previous, next) &&
        !(
          previous &&
          samePreviewInputs(previous, next, "refusal") &&
          previous.batch.state._tag === "failed"
        ) &&
        !failedSizes(yield* readChecks(), threadId, next)
      ) {
        const picture = yield* drawingAt(threadId, next.batch.plan);
        // Cleanup can remove the preview between reading its file and its
        // step log. If busy, let Send check its own branch without waiting.
        const preview = drawing
          ? Option.some(drawing.job.saved)
          : yield* previews.tryWithLock(source.documentId, load(previewFile(source.documentId)));
        const old = Option.getOrNull(preview);
        if (
          Option.isSome(preview) &&
          picture.canCheckLater(next.statuses) &&
          !(
            old &&
            (old.batch.state._tag === "failed" || old.refusal?._tag === "failed") &&
            samePreviewInputs(old, next, "refusal")
          )
        )
          sizeClicks.set(next.agreed, () => !picture.isBlocked());
      }
      if (
        drawing?.job.threadId === threadId &&
        !drawing.release &&
        !next.places &&
        !next.looks &&
        !next.siblings?.length &&
        isOfThisApp(drawing.job.saved) &&
        samePreviewInputs(drawing.job.saved, next)
      )
        return yield* joinPreview(threadId, ref, next, drawing);
      if (!next.places && !next.looks && lastUse.has(source.documentId)) {
        // Never queue the user's click behind a rebuild or cleanup, even one in another chat.
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => checkingClicks.set(threadId, { previous, plan: next })),
          () =>
            previews
              .tryWithLock(source.documentId, takePreview(threadId, ref, next))
              .pipe(
                Effect.flatMap((taken) =>
                  Option.isSome(taken) && taken.value && taken.value !== "branch-changed"
                    ? Effect.succeed(taken.value)
                    : startApply(jobFor(threadId, ref, next), next),
                ),
              ),
          () => Effect.sync(() => checkingClicks.delete(threadId)),
        );
      }
      return yield* startApply(jobFor(threadId, ref, next), next);
    });
  const apply = (input: CadApplyInput) =>
    input.undoSizeSend !== undefined &&
    (input.queueAfter !== undefined ||
      input.resumeSend !== undefined ||
      !input.mergesWhenClean ||
      input.revision === undefined ||
      input.placing ||
      input.closes !== undefined)
      ? Effect.fail(requestError("batch-changed"))
      : input.queueAfter === undefined
        ? actions.withLock(input.threadId, applyNow(input))
        : queue(input);

  /** Merges whose result is being read back right now. */
  const verifying = new Map<ThreadId, Deferred.Deferred<void>>();

  /** Lets that finish first, so that a click never does the same work beside it. */
  const verifiedJobOf = Effect.fn("CadBatches.verifiedJobOf")(function* (input: CadBatchInput) {
    const job = yield* jobOf(input);
    const pending = verifying.get(input.threadId);
    if (job.saved.batch.state._tag !== "merged-unverified" || pending === undefined) return job;
    yield* Deferred.await(pending);
    return yield* jobOf(input);
  });

  /** Stops when Onshape says anything else of a robot with held parts than it did when that was checked. */
  const requireAsChecked = Effect.fnUntraced(function* (job: Job) {
    if (!hasHolds(job.saved) || (yield* readChecked(job).pipe(rejected("check"))) !== null) return;
    const held = job.saved.places!.parts.filter(({ hold }) => hold !== undefined);
    const what = "that Onshape says the same of the robot as before";
    return yield* new BatchStopped({ failure: holdsFailure(held, [{ _tag: "not-said", what }]) });
  });

  /**
   * An earlier merge that got lost merges the branch as it is when it arrives, whatever has been checked. So
   * another one is only sent once that cannot happen any more, and if both sides are still as the user
   * confirmed them. Returns what `sendMerge` does.
   */
  const sendOnlyMerge = Effect.fn("CadBatches.sendOnlyMerge")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    /** Whether the earlier one could still arrive when this click began to look at both sides. */
    mayBeOvertaken: boolean,
  ) {
    if (!mayBeOvertaken) return yield* sendMerge(job, branchId);
    yield* Effect.sleep(yield* lateFor(job.saved.mergeLostAt));
    yield* requireAsChecked(job);
    const { batch, checked } = job.saved;
    // It has landed, or someone has changed main. Either way the user has to look again.
    const lookAtMain = Effect.gen(function* () {
      if ((yield* job.onshape.microversion(job.mainId)) === batch.checkedAgainst) return null;
      return yield* settleMerge(job);
    }).pipe(
      Effect.catch(
        Effect.fnUntraced(function* (cause) {
          yield* Effect.logWarning("Could not look for a lost CAD merge", { cause });
          // Nobody knows whether it has landed. Nothing was sent, so there is nothing new to wait for.
          yield* job.setState({ _tag: "interrupted", during: "merging" });
          return { mayRefresh: false };
        }),
      ),
    );
    // First, because whoever has merged the branch may have removed it too.
    const landed = yield* lookAtMain;
    if (landed !== null) return landed.mayRefresh;
    const branchNow = yield* readVersion(job, branchId);
    if (branchNow !== checked?.microversionId) return yield* stopped("branch-changed");
    // Again, because Onshape overwrites what is saved to main after this.
    const moved = yield* lookAtMain;
    if (moved !== null) return moved.mayRefresh;
    return yield* sendMerge(job, branchId);
  });

  const mergeInBackground = Effect.fn("CadBatches.mergeInBackground")(function* (
    job: Job,
    input: CadBatchInput,
    branchId: OnshapeWorkspaceId,
    /** What it was before this click. An earlier merge that was lost stays open. */
    mergeSentAt: OnshapeMicroversionId | null,
    mayBeOvertaken: boolean,
  ) {
    const verified = yield* Deferred.make<void>();
    verifying.set(input.threadId, verified);
    takingNext.add(input.batchId);
    let mayRefresh: boolean | Receipt = false;
    const verify = settle(
      job,
      sendOnlyMerge(job, branchId, mayBeOvertaken).pipe(
        Effect.map((isAllThere) => {
          mayRefresh = isAllThere;
        }),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            const { state, checkedAgainst } = job.saved.batch;
            if (state._tag !== "merging" || isLocal(error)) return yield* error;
            if (error._tag !== "BatchStopped" && mayHaveLanded(error)) return yield* error;
            // Refused. A browser may have sent it twice, though, and this may be the answer to the
            // second. Only an unchanged main holds no merge. Otherwise nobody knows, as when the answer
            // is lost.
            const mayBeTheSecond =
              error._tag === "BatchStopped" ||
              error._tag === "OnshapeBlockedError" ||
              error._tag === "OnshapeSignedOutError";
            const now = mayBeTheSecond
              ? yield* job.onshape.microversion(job.mainId).pipe(Effect.orElseSucceed(() => null))
              : checkedAgainst;
            if (now !== checkedAgainst) {
              return yield* new OnshapeUnavailableError({ maybeSent: true });
            }
            yield* job.set({ ...job.saved, mergeSentAt });
            return yield* error;
          }),
        ),
      ),
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          verifying.delete(input.threadId);
          return Deferred.succeed(verified, undefined);
        }),
      ),
    );
    const finish = whileFinishing(
      input.threadId,
      "checking",
      verify.pipe(
        Effect.andThen(
          Effect.suspend(() =>
            typeof mayRefresh !== "boolean" && mayRefresh.merged
              ? updateAfterMerge(input, mayRefresh)
              : mayRefresh
                ? whileFinishing(input.threadId, "updating", updateAfterMerge(input, mayRefresh))
                : Effect.void,
          ),
        ),
        Effect.ensuring(clearQueue(input)),
      ),
    );
    // The merge still owns refresh and cleanup. Only the write and its
    // readback take priority over previews in the shared desktop queue.
    yield* inBackground(finish);
    yield* Deferred.await(verified);
  });

  /** Transfer only a proven table write to the user's existing merge path. */
  const trySizeSend = Effect.fn("CadBatches.trySizeSend")(function* (
    job: Job,
    branchId: OnshapeWorkspaceId,
    version: OnshapeMicroversionId,
    running: NonNullable<Drawing["early"]>["list"],
    listed: BatchOnshape.BranchFeatures | undefined,
  ): Effect.fn.Return<boolean, OnshapeError | BatchStopped | CadLocalError> {
    const { batch, tables, versionAfter, mergeSentAt } = job.saved;
    const { source, variableChanges = [] } = batch.plan;
    const before = tables?.start?.[0];
    if (
      !before ||
      !tables?.isSent ||
      tables.start?.length !== 1 ||
      !SizeChecks.simpleSizes(before, variableChanges) ||
      !sameRows(before, tables.base[0]!) ||
      !isAllProven(job.saved) ||
      versionAfter !== version ||
      hasOtherWork(job.saved, version) ||
      batch.checkedAgainst !== source.microversionId ||
      mergeSentAt !== null ||
      job.saved.movedRollbackBar ||
      isTakenBack(job.saved)
    )
      return false;

    const requirePreview = Effect.fnUntraced(function* (now: BatchOnshape.BranchFeatures) {
      if (now.microversionId !== version) return yield* stopped("branch-changed");
      if (!now.isRolledToEnd) return yield* stopped("rolled-back");
      if (
        !now.features.some(
          ({ featureId }) =>
            isBroken(now.statuses[featureId] ?? "UNKNOWN") &&
            job.saved.statuses[featureId] !== "ERROR",
        )
      )
        return;
      const { problems } = yield* findProblems(job, branchId, now);
      return yield* new BatchStopped({
        failure: { _tag: "rebuild-failed", problems: problemsIn(job, problems) },
      });
    });
    yield* timed("readbackMs", verifyTables(job, branchId));
    const input = { threadId: job.threadId, batchId: batch.batchId };
    return yield* actions.withLock(
      job.threadId,
      Effect.gen(function* () {
        if ((yield* timed("branchTipMs", readVersion(job, branchId))) !== version)
          return yield* stopped("branch-changed");
        const main = yield* timed(
          "baseTipMs",
          job.onshape.microversion(job.mainId).pipe(BatchOnshape.refusedMeansBlocked),
        );
        if (
          main !== batch.checkedAgainst ||
          isTakenBack(job.saved) ||
          !sizeClick(job.saved) ||
          failedSizes(yield* readChecks(), job.threadId, job.saved)
        )
          return false;
        const finished = running?.pollUnsafe();
        const now = finished && running ? yield* Fiber.join(running) : listed;
        if (now) yield* requirePreview(now);
        if (isTakenBack(job.saved)) return false;
        yield* Effect.gen(function* () {
          yield* job.set({
            ...withState(job.saved, { _tag: "merging" }),
            mergeSentAt: main,
            sizeBranch: version,
          });
          // Saving can yield to the outstanding preview. Once the merge
          // starts no other answer can affect the already-sent request.
          const late = running?.pollUnsafe();
          if ((!finished && late) || !sizeClick(job.saved) || isTakenBack(job.saved)) {
            const { sizeBranch: _, ...again } = job.saved;
            yield* job.set({ ...withState(again, { _tag: "checking" }), mergeSentAt: null });
            if (running && late) yield* requirePreview(yield* Fiber.join(running));
            return;
          }
          yield* runSend(mergeInBackground(job, input, branchId, null, false));
        }).pipe(Effect.uninterruptible);
        return !!job.saved.sizeBranch;
      }),
    );
  });

  /** Only while holding `actions`. */
  const mergeNow = Effect.fn("CadBatches.mergeNow")(
    function* (input: CadMergeInput, yesId?: string) {
      const job = yield* jobOf(input);
      // Stop can take back this click during the history read. Never treat that as a manual Merge.
      if (yesId !== undefined && job.saved.agreed?.yesId !== yesId) return published(job.saved);
      const { state, branchWorkspaceId: branchId, checkedAgainst } = job.saved.batch;
      const { checked } = job.saved;
      if (
        state._tag !== "ready-to-merge" ||
        branchId === null ||
        checked?.microversionId !== input.checkedBranch
      ) {
        return yield* requestError("batch-changed");
      }
      if (job.saved.siblings?.some((tab) => !tab.checked))
        return yield* requestError("batch-changed");
      // A check may have begun because the card was open for long.
      yield* makeWay;
      // An older version of Weaver may have sent it. Discarding it is still possible.
      if (
        [job, ...otherJobs(job)].some(
          ({ saved }) => misleadingProblem(saved.baseFeatures, saved.workingFeatures) !== null,
        )
      )
        return yield* requestError("invalid-edit");
      if (!maySend(job.saved)) return yield* requestError("batch-of-other-app");
      const { placed } = job.saved.batch.plan;
      const { places } = job.saved;
      // What the user sees on the robot is what goes into main.
      if (placed !== undefined && places !== undefined) {
        const sent = { threadId: input.threadId, on: placed.on, parts: places.parts };
        if (!(yield* placedSends.areAsTaken(sent))) return yield* requestError("places-changed");
      }
      // Before the first look, because the time may run out while its answer is on the way.
      const mayBeOvertaken =
        job.saved.mergeSentAt !== null && (yield* lateFor(job.saved.mergeLostAt)) > 0;
      // An earlier merge whose answer was lost may have landed since. Someone may even have removed
      // its branch, so main is asked first.
      if (job.saved.mergeSentAt !== null) {
        const { mayBeInMain } = job.saved.batch;
        yield* settleFor(job, input).pipe(BatchOnshape.refusedMeansBlocked);
        // Main may hold it after all, and what the user confirmed did not say so.
        const isNews = job.saved.batch.mayBeInMain !== mayBeInMain;
        if (isNews || job.saved.batch.state._tag !== "ready-to-merge") return published(job.saved);
      }
      // They can have been placed since the part was sent.
      if (job.saved.baseFeatures.length === 0)
        yield* requireWithCopies(input.threadId, job.saved.batch.plan.source);

      // Nothing has been written yet, so a failed read leaves the batch ready.
      const isAsChecked = yield* requireAsChecked(job).pipe(
        // Last, so that as little as can be happens between this and the merge.
        Effect.andThen(readVersion(job, branchId)),
        Effect.filterOrFail(
          (microversionId) => microversionId === checked.microversionId,
          () => stopped("branch-changed"),
        ),
        Effect.as(true),
        Effect.catchIf(isStopped, (stop) => settle(job, Effect.fail(stop)).pipe(Effect.as(false))),
      );
      if (!isAsChecked) return published(job.saved);

      const mainNow = yield* job.onshape
        .microversion(job.mainId)
        .pipe(BatchOnshape.refusedMeansBlocked);
      if (mainNow !== checkedAgainst || isLookOverdue(job.saved)) {
        if (!isOfThisApp(job.saved)) return yield* requestError("batch-of-other-app");
        // The lost merge may have landed only just now.
        if (job.saved.mergeSentAt !== null) yield* rememberDoubt(job);
        yield* dropModel(job);
        const { agreed, ...again } = startedOver(job.saved);
        return yield* startApply(job, {
          ...again,
          ...(agreed && { agreed: { ...agreed, rebuilds: agreed.rebuilds + 1 } }),
        });
      }
      const begin = Effect.suspend(() =>
        isTakenBack(job.saved)
          ? Effect.fail(requestError("batch-changed"))
          : startWork(
              job,
              {
                ...withState(job.saved, { _tag: "merging" }),
                mergeSentAt: job.saved.mergeSentAt ?? mainNow,
              },
              mergeInBackground(job, input, branchId, job.saved.mergeSentAt, mayBeOvertaken),
            ),
      );
      // Reading both sides took a while, in which the user can have moved a part.
      return yield* placed === undefined || places === undefined
        ? begin
        : placedSends.whileAsTaken(
            { threadId: input.threadId, on: placed.on, parts: places.parts },
            begin,
          );
    },
    // Also while it looks at both sides, which are several calls.
    (effect) => asSending(effect),
  );
  const merge: CadBatches["Service"]["merge"] = (input) =>
    actions.withLock(input.threadId, mergeNow(input));

  /**
   * A history description alone can name the wrong tab. Require a continuous history between
   * the two versions and matching tab ids and versions. For features that can read another
   * Part Studio, or a changed Variable Studio, we cannot rule out a dependency.
   */
  const onlyOtherTabs = Effect.fn("CadBatches.onlyOtherTabs")(
    function* ({ saved, onshape, mainId }: Job) {
      const { batch, baseFeatures, workingFeatures, start } = saved;
      const {
        checkedAgainst,
        plan: { source, placed },
      } = batch;
      if (
        checkedAgainst === null ||
        placed ||
        !isAsAnswered(baseFeatures, start ?? undefined) ||
        !standsAlone(baseFeatures) ||
        !standsAlone(workingFeatures)
      )
        return false;
      const history = yield* onshape.history(mainId);
      const since = source.microversionId;
      const entries = history.slice(0, history.findIndex(({ before }) => before === since) + 1);
      if (entries[0]?.microversionId !== checkedAgainst || !isChain(entries, since)) return false;
      const before = yield* onshape.tabsAt(since);
      const now = yield* onshape.tabsAt(checkedAgainst);
      if (before.length !== now.length || !before.some(({ id }) => id === source.elementId))
        return false;
      const changed = new Set<string>();
      for (const tab of before) {
        const after = now.find(({ id }) => id === tab.id);
        if (!after || after.name !== tab.name || after.elementType !== tab.elementType)
          return false;
        if (after.microversionId === tab.microversionId) continue;
        if (
          tab.id === source.elementId ||
          !["PARTSTUDIO", "ASSEMBLY", "DRAWING"].includes(tab.elementType ?? "") ||
          before.filter(({ name }) => name === tab.name).length !== 1
        )
          return false;
        changed.add(tab.name);
      }
      const named = new Set(entries.map(({ tab }) => tab));
      return named.size === changed.size && [...changed].every((name) => named.has(name));
    },
    Effect.orElseSucceed(() => false),
  );

  /**
   * After a check: the merge that the user has agreed to, by the way and with the guards of a click on it. If
   * there is anything to decide, or it cannot begin, the yes is over and the batch waits for the user.
   */
  const mergeAsAgreed: (input: CadBatchInput) => Effect.Effect<void> = Effect.fn(
    "CadBatches.mergeAsAgreed",
  )(
    function* (input: CadBatchInput) {
      const before = yield* jobOf(input);
      const { saved } = before;
      const { batch, agreed, checked } = saved;
      const { state } = batch;
      if (agreed === undefined || state._tag !== "ready-to-merge" || checked === null) return;
      let found = whyAskAfter(saved, agreed, state);
      for (const { saved: tab } of otherJobs(before)) {
        if (!tab.checked) return;
        const { problems, assemblies, otherPartsGone, shape, looks } = tab.checked;
        const reason = whyAsk(
          tab.batch.plan,
          {
            _tag: "ready-to-merge",
            problems,
            ...(assemblies && { assemblies }),
            ...(otherPartsGone && { otherPartsGone }),
            ...(shape && { shape }),
            ...(looks && { looks }),
          },
          {
            isBranchOwn: isAllProven(saved),
            isMainNewer: batch.checkedAgainst !== tab.batch.plan.source.microversionId,
            hasNewHole: addedHoles(tab.batch).length > 0,
            namesOldPart: (tab.batch.plan.partLooks ?? []).some(({ madeBy }) =>
              idsOf(tab.baseFeatures).includes(madeBy),
            ),
          },
        );
        if (reason && (!found || found === "others-changed")) found = reason;
      }
      if (
        !saved.siblings?.length &&
        found === "others-changed" &&
        !agreed.isResynced &&
        // For Take back the checked inverse was built against current Main
        // after requiring the complete original row definitions on that branch.
        (saved.undoSizeSend || (yield* onlyOtherTabs(before)))
      )
        found = agreed.rebuilds > 1 ? "main-keeps-moving" : null;
      const reason =
        found ??
        (yield* mergeNow({ ...input, checkedBranch: checked.microversionId }, agreed.yesId).pipe(
          Effect.as("unknown" as const),
          Effect.tapError((error) =>
            Effect.logWarning("A CAD merge could not begin", { cause: error._tag }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              error._tag === "CadRequestError" && error.reason === "places-changed"
                ? error.reason
                : ("unknown" as const),
            ),
          ),
        ));
      const job = yield* jobOf(input);
      // Else it goes on, or the user has taken back the yes meanwhile and needs no reason.
      if (job.saved.agreed === undefined || job.saved.batch.state._tag !== "ready-to-merge") return;
      const names = reason === "others-changed" ? changedByOthers(saved) : [];
      yield* job.set({ ...withoutYes(job.saved), asks: { reason, names } });
      yield* Effect.logWarning("A CAD batch waits for a decision", { reason });
    },
    // Another batch has taken its place, or the disk is full. Nothing is merged, and nobody waits for it.
    (effect, { threadId }) =>
      Effect.onError(effect, () => Effect.flatMap(Effect.orDie(open(threadId)), takeBackYes)),
    (effect, { threadId }) => actions.withLock(threadId, effect),
    logOnly("Did not go on with a CAD batch by itself"),
  );

  /** The user has stopped it right before the merge, or it could not begin. Now they decide, so they need the shape. */
  const showUnseen: (input: CadBatchInput) => Effect.Effect<void> = Effect.fn(
    "CadBatches.showUnseen",
  )(
    function* (input: CadBatchInput) {
      const job = yield* jobOf(input);
      if (isReadyUnseen(job.saved)) yield* startApply(job, withoutYes(job.saved));
    },
    (effect, { threadId }) => actions.withLock(threadId, effect),
    logOnly("Could not bring the shape of a CAD batch that waits for the user"),
  );

  const stopSend = Effect.fn("CadBatches.stopSend")(function* (input: CadBatchInput) {
    const { ref, saved: now } = yield* jobOf(input);
    /** A merge was sent. One that got no answer may have landed, or do so later. */
    const isTooLate = ({ batch: { state }, agreed, mergeSentAt }: SavedBatch) =>
      state._tag === "merging" ||
      hasLanded(state) ||
      (mergeSentAt !== null && agreed === undefined);
    if (isTooLate(now)) return yield* requestError("batch-not-ready");
    // At once, also for a merge that is just about to begin.
    yield* takeBackYes(ref);
    return yield* Effect.gen(function* () {
      const { saved } = yield* jobOf(input);
      if (isTooLate(saved)) return yield* requestError("batch-not-ready");
      // Another window can have gone on with it meanwhile, with a yes of its own.
      yield* takeBackYes(ref);
      return published(withoutYes(saved));
    }).pipe((look) => actions.withLock(input.threadId, look));
  });

  const checkMerge = Effect.fn("CadBatches.checkMerge")(
    function* (input: CadBatchInput) {
      const job = yield* verifiedJobOf(input);
      const { state } = job.saved.batch;
      const isOpen =
        state._tag === "merged-unverified" ||
        (state._tag === "interrupted" && state.during === "merging");
      if (isOpen) yield* settleFor(job, input).pipe(BatchOnshape.refusedMeansBlocked);
      // It never arrived, so the user decides again, and needs the shape for that.
      if (isReadyUnseen(job.saved)) return yield* startApply(job, withoutYes(job.saved));
      // Anything else is known already, perhaps because another window asked first.
      return published(job.saved);
    },
    (effect, { threadId }) => actions.withLock(threadId, effect),
  );

  /** Finds branches whose creation we did not hear of. The user must see those before they go. */
  const adoptForDiscard = Effect.fn("CadBatches.adoptForDiscard")(function* (job: Job) {
    if (!job.saved.creatingBranch) return;
    const shown = job.saved.retiredBranches.length;
    yield* adoptBranches(job);
    if (job.saved.retiredBranches.length > shown) return yield* requestError("batch-changed");
  });

  // A multi-tab Send can run beside a preview. A failed preview can also finish
  // before Send and leave its own workspace. Never wait behind an active write.
  const retireRefusedPreview = Effect.fnUntraced(function* (job: Job) {
    const { documentId } = job.saved.batch.plan.source;
    const matches = (other: Job) =>
      other.threadId === job.threadId && refusedCheck(job.saved, other.saved);
    const drawing = drawingNow.get(documentId);
    if (drawing && matches(drawing.job)) return yield* stopDrawing(drawing);
    if (!lastUse.has(documentId)) return;
    yield* previews
      .tryWithLock(
        documentId,
        Effect.gen(function* () {
          const old = yield* readPreview(documentId);
          if (old && matches(old)) yield* retirePreview(old, true);
        }),
      )
      .pipe(logOnly("Could not retire a refused preview"));
  });

  /** Only while holding `actions`. */
  const discardNow = Effect.fn("CadBatches.discardNow")(function* (input: CadDiscardInput) {
    const job = yield* verifiedJobOf(input);
    const { state } = job.saved.batch;
    const { checkedBranch, branchWorkspaceId, replacedBranchIds } = published(job.saved);
    const { seen } = input;
    if (
      state._tag !== seen.state ||
      checkedBranch !== seen.checkedBranch ||
      branchWorkspaceId !== seen.branchWorkspaceId ||
      replacedBranchIds.join() !== seen.replacedBranchIds.join()
    ) {
      return yield* requestError("batch-changed");
    }
    switch (state._tag) {
      case "applying":
      case "checking":
      case "merging":
      case "discarded":
        return yield* requestError("batch-not-ready");
    }
    // Main has the changes, so only the branches are left to remove.
    if (hasLanded(state)) {
      yield* Effect.gen(function* () {
        yield* adoptForDiscard(job);
        yield* removeBranches(job, { onlyUnchanged: false });
      }).pipe(BatchOnshape.refusedMeansBlocked);
      return published(job.saved);
    }
    let mayBeInMain = false;
    if (mayBeMerged(job.saved)) {
      const { isUnknown } = yield* settleIfThere(job, input);
      if (hasLanded(job.saved.batch.state)) return published(job.saved);
      mayBeInMain = isUnknown && job.saved.mergeSentAt !== null;
    }
    yield* Effect.gen(function* () {
      yield* adoptForDiscard(job);
      yield* removeBranches(job, { onlyUnchanged: false });
      const isLost = job.saved.mergeSentAt !== null;
      const refusal = previewResult(job.saved);
      yield* job.set(
        withState(refusal._tag === "failed" ? { ...job.saved, refusal } : job.saved, {
          _tag: "discarded",
          mayBeInMain: mayBeInMain || isLost,
        }),
      );
      if (job.saved.refusal) yield* retireRefusedPreview(job);
      if (!isLost) {
        yield* dropModel(job);
        // Send may have won before the timer produced any picture. Leave the
        // same retry signal as a missing check for a viewer opened later.
        const { draftRevision } = job.saved.batch.plan;
        if (!job.saved.refusal && quietRevision(job.threadId) === draftRevision)
          yield* SubscriptionRef.update(yield* observationFor(job.threadId), (prior) =>
            prior && prior.draftRevision >= draftRevision
              ? prior
              : ({ _tag: "unavailable", draftRevision, reason: "unknown" } as const),
          );
        return;
      }
      // A lost merge may have landed until its branch was gone. Now it cannot any more. Without an answer
      // the user is told that main may hold it.
      const { isUnknown } = yield* settleIfThere(job, input).pipe(
        Effect.orElseSucceed(() => ({ isUnknown: true })),
      );
      // Then its shape is looked at until main's is here.
      if (hasLanded(job.saved.batch.state)) return;
      yield* dropModel(job);
      yield* job.setState({ _tag: "discarded", mayBeInMain: isUnknown });
    }).pipe(
      rejected("discard"),
      Effect.catchIf(isStopped, (stop) => settle(job, Effect.fail(stop))),
    );
    return published(job.saved);
  });
  const discard: CadBatches["Service"]["discard"] = (input) =>
    actions.withLock(input.threadId, discardNow(input));

  const sync = Effect.fn("CadBatches.sync")(
    function* (input: CadSyncInput) {
      const ref = yield* open(input.threadId);
      const previous = yield* SubscriptionRef.get(ref);
      if (!previous) return yield* together.syncPart(input);
      return yield* together.syncPart({
        ...input,
        alreadyAdded: (source, baseFeatures, operations, main) => {
          const tab = previousTab(previous, source);
          if (!tab) return false;
          const earlierFeatureIds = partFeatureIds(tab);
          return (
            earlierFeatureIds.length > 0 &&
            addedBefore(
              { earlierFeatureIds, baseFeatures, ...(tab.madeFor && { madeFor: tab.madeFor }) },
              operations,
              main,
            ).length > 0
          );
        },
      });
    },
    (effect, input) =>
      input.keep ? actions.withLock(input.threadId, effect) : together.syncPart(input),
  );

  return CadBatches.of({
    sync,
    watchDraft,
    checkDraft: Effect.fn("CadBatches.checkDraft")(({ threadId, draftRevision }) =>
      scheduleCheck(threadId, draftRevision, "agent"),
    ),
    currentVerdict,
    previewStatus,
    previewFor,
    setTarget,
    apply,
    merge,
    stopSend,
    checkMerge,
    discard,
    betweenActions: actions.withLock,
    lastSend: Effect.fn("CadBatches.lastSend")(function* ({ threadId }) {
      const current = yield* SubscriptionRef.get(yield* open(threadId));
      const click = checkingClicks.get(threadId);
      const saved = click?.previous === current ? click.plan : current;
      if (!saved) return null;
      return {
        accountId: saved.accountId,
        batch: published(saved),
        variableStudios: saved.tables?.base ?? [],
        tabs: [partOf(saved), ...(saved.siblings ?? [])],
      };
    }),
    latest: ({ threadId }) =>
      Stream.unwrap(
        Effect.map(open(threadId), (ref) =>
          // Both as they are now, however late a client comes to read it. Of two changes it would get pairs that
          // never were, such as a merge that seems to be left alone.
          Stream.merge(
            Stream.merge(SubscriptionRef.changes(ref), SubscriptionRef.changes(finishing)),
            SubscriptionRef.changes(sizes.records),
          ).pipe(
            Stream.mapEffect(() =>
              Effect.all([SubscriptionRef.get(ref), SubscriptionRef.get(finishing), readChecks()]),
            ),
            Stream.map(([saved, all, checks]) => ({
              saved,
              step: all.get(threadId)?.step,
              broken: saved && failedSizes(checks, threadId, saved),
            })),
            Stream.changesWith(
              (a, b) => a.saved === b.saved && a.step === b.step && a.broken === b.broken,
            ),
          ),
        ),
      ).pipe(
        Stream.map(({ saved, step, broken }) => {
          if (saved === null) return null;
          const batch = {
            ...published(saved),
            ...(broken?.features && {
              brokenSizes: {
                batchId: broken.batchId,
                features: broken.features.map((f) => f.name),
              },
            }),
          };
          return step !== undefined && hasLanded(batch.state)
            ? { ...batch, finishing: step, ...(acceptsNext(saved) && { canQueue: true as const }) }
            : batch;
        }),
      ),
  });
});

export const layer = Layer.effect(CadBatches, make);
