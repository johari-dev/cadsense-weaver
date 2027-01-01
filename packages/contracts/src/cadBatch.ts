import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  CadManifest,
  CadPartStudioRef,
  CadVariableStudio,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeFeatureStatus,
  OnshapeMicroversionId,
  OnshapeVariableTable,
  OnshapeWorkspaceId,
} from "./cadDocument.ts";
import { OnshapeError } from "./cadOnshape.ts";
import { CadPlacedOn } from "./cadPlacing.ts";
import { CadShapeCheck } from "./cadShapeCheck.ts";

/** One change to a feature list. Edits to the draft and the plan sent to Onshape use the same operations. */
export const CadOperation = Schema.Union([
  /**
   * `feature.featureId` is a placeholder made here. Later features may refer to it, and the batch's
   * `featureIds` gives the id Onshape chose instead.
   */
  Schema.TaggedStruct("add-feature", {
    feature: OnshapeFeature,
    /** Null puts it first. */
    afterFeatureId: Schema.NullOr(OnshapeFeatureId),
  }),
  /** Replaces the feature that has the same `featureId`. */
  Schema.TaggedStruct("update-feature", { feature: OnshapeFeature }),
  Schema.TaggedStruct("delete-feature", { featureId: OnshapeFeatureId }),
]);
export type CadOperation = typeof CadOperation.Type;

/** A new value for a variable that a Variable Studio already has. */
export const CadVariableChange = Schema.Struct({
  elementId: OnshapeElementId,
  name: Schema.String,
  /** What the user typed, such as `#width / 2`. */
  expression: Schema.String,
});
export type CadVariableChange = typeof CadVariableChange.Type;

const Corner = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
const Channel = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));
/**
 * The name and color that one of the part's bodies gets, which Onshape keeps apart from the features. The
 * body is named as for a placed part: the earliest feature that made any of it, and its number among those.
 */
export const CadPartLook = Schema.Struct({
  madeBy: OnshapeFeatureId,
  nth: NonNegativeInt,
  /** Onshape allows no more. */
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /** sRGB red, green and blue. */
  color: Schema.optionalKey(Schema.Tuple([Channel, Channel, Channel])),
  /**
   * How many bodies the feature made when this was given, and the box around this one, in meters. Nobody can
   * tell without it which one it is after the next edit.
   */
  given: Schema.Struct({ count: NonNegativeInt, min: Corner, max: Corner }),
});
export type CadPartLook = typeof CadPartLook.Type;
/** One for each body at most. Absent when there are none, and from a server that knows none. */
const partLooks = Schema.optionalKey(Schema.Array(CadPartLook));

/** Changes in other Part Studios included in the same document Send. Shared values count once. */
const otherParts = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      source: CadPartStudioRef,
      name: Schema.String,
      count: NonNegativeInt,
    }),
  ),
);

/** The local copy a user and an agent edit together. */
export const CadDraft = Schema.Struct({
  otherParts,
  documentHistory: Schema.optionalKey(
    Schema.Struct({
      undo: Schema.Boolean,
      redo: Schema.Boolean,
      undoPart: Schema.Boolean,
    }),
  ),
  /** Null for a part that was started here and has never been in Onshape. */
  manifest: Schema.NullOr(CadManifest),
  /** In build order. */
  baseFeatures: Schema.Array(OnshapeFeature),
  workingFeatures: Schema.Array(OnshapeFeature),
  /** As of the last sync, so they do not follow edits to `workingFeatures`. */
  variableTables: Schema.Array(OnshapeVariableTable),
  /** The ones whose values this draft can change, as of the last sync. Not those of other documents. */
  variableStudios: Schema.Array(CadVariableStudio),
  /** In the order of their rows. Apart from `operations`, because they go to other tabs. */
  variableChanges: Schema.Array(CadVariableChange),
  partLooks,
  /** Goes up with every edit, sync and import, and never restarts within a thread. Writers send the one they read, so no one overwrites an edit unseen. */
  revision: NonNegativeInt,
  /** The revision that the history began with. It begins anew when a sync or import brings other features. */
  historySince: NonNegativeInt,
  /** Placements of unsent features keep the original history's identity across a rebase. */
  placementSince: Schema.optionalKey(NonNegativeInt),
  /** The difference between the two feature lists, in the order Apply would send it. */
  operations: Schema.Array(CadOperation),
  /** Why direct edits to the working files are not in this draft, which is the last valid one. */
  workingFilesProblem: Schema.NullOr(Schema.String),
});
export type CadDraft = typeof CadDraft.Type;

/** `files` is a direct save of the working files, which either a person or an agent may have made. */
export const CadDraftAuthor = Schema.Literals(["user", "agent", "files"]);
export type CadDraftAuthor = typeof CadDraftAuthor.Type;

/** A saved version without its features, for listing. */
export const CadDraftVersionSummary = Schema.Struct({
  revision: CadDraft.fields.revision,
  author: CadDraftAuthor,
  savedAt: IsoDateTime,
  /** A hash of the version's edits, so equal versions have equal ids without loading them. Ignores the ids Onshape adds beside a query. */
  contentId: TrimmedNonEmptyString,
  /** The revision that undo leads to from this version. Null when there is none, or it is no longer kept. */
  undoTo: Schema.NullOr(NonNegativeInt),
  /** The same for redo. */
  redoTo: Schema.NullOr(NonNegativeInt),
  /** It changes values in a Variable Studio, so it only fits the tables it was made on. */
  changesVariables: Schema.optionalKey(Schema.Literal(true)),
});
export type CadDraftVersionSummary = typeof CadDraftVersionSummary.Type;

/**
 * The draft as one edit left it. History starts over when the user discards the draft, or when a sync
 * or import brings another Part Studio or feature list, because an older version would undo what
 * others changed. Otherwise it continues, also when a sync fails or finds the same feature list.
 */
export const CadDraftVersion = Schema.Struct({
  ...CadDraftVersionSummary.fields,
  workingFeatures: CadDraft.fields.workingFeatures,
  variableChanges: CadDraft.fields.variableChanges,
  partLooks,
});
export type CadDraftVersion = typeof CadDraftVersion.Type;

/** What Apply sends, fixed at the moment the user clicked it. */
export const CadPlan = Schema.Struct({
  otherParts,
  source: CadPartStudioRef,
  draftRevision: NonNegativeInt,
  operations: Schema.Array(CadOperation),
  /** Sent before the operations, which may need them. Absent when there are none. */
  variableChanges: Schema.optionalKey(Schema.Array(CadVariableChange)),
  /** Sent once the operations are checked. */
  partLooks,
  /** The parts that go on the assembly, after all else. Absent when there are none. */
  placed: Schema.optionalKey(
    Schema.Struct({
      on: CadPlacedOn,
      /** The assembly's name. */
      assembly: Schema.String,
      /** Of the placed parts as the user saw them. */
      revision: NonNegativeInt,
      count: NonNegativeInt,
      /** How many of them are held to a part that is there. Absent for none. */
      held: Schema.optionalKey(NonNegativeInt),
    }),
  ),
});
export type CadPlan = typeof CadPlan.Type;

/** A feature that did not rebuild cleanly, with what a person needs to find and fix it. */
export const CadFeatureProblem = Schema.Struct({
  featureId: OnshapeFeatureId,
  name: Schema.String,
  featureType: Schema.String,
  /**
   * As Onshape reports it. Also `ERROR` for a feature that silently lost a pick, for a change Onshape
   * refused, and for one that was left out because it needs a refused one.
   */
  status: OnshapeFeatureStatus,
  /** Readable, null when Onshape gives no reason. */
  reason: Schema.NullOr(Schema.String),
  /** The parameter at fault, when Onshape names one. */
  parameterId: Schema.NullOr(Schema.String),
  /** The plan's operation that touched this feature. Null when a change elsewhere broke it. */
  operationIndex: Schema.NullOr(NonNegativeInt),
  /** It was already failing on the base, so the batch is not to blame. */
  brokenBefore: Schema.Boolean,
  /**
   * The feature that has to be fixed first, never a link in between. Null or absent when this is a
   * first cause itself, as far as Weaver can tell. First causes come first in a list of problems.
   */
  causedBy: Schema.optionalKey(Schema.NullOr(OnshapeFeatureId)),
});
export type CadFeatureProblem = typeof CadFeatureProblem.Type;

const conflictFields = { featureId: OnshapeFeatureId, name: Schema.String };

/** The draft and Onshape's main workspace changed the same thing since the last sync. */
export const CadConflict = Schema.Union([
  Schema.TaggedStruct("same-field", {
    ...conflictFields,
    /** A `parameterId`, or a field of the feature itself such as `suppressed`. */
    field: Schema.String,
    /** Each is absent where that side does not have the field. */
    base: Schema.optionalKey(Schema.Json),
    local: Schema.optionalKey(Schema.Json),
    main: Schema.optionalKey(Schema.Json),
  }),
  /** One side deleted a feature that the other side edited. */
  Schema.TaggedStruct("edit-versus-delete", {
    ...conflictFields,
    deletedBy: Schema.Literals(["local", "main"]),
  }),
  /** Main has another value than the draft for a variable that both changed. */
  Schema.TaggedStruct("variable-value", {
    /** The Variable Studio's name. */
    table: Schema.String,
    name: Schema.String,
    local: Schema.String,
    /** Null when main no longer has the variable. */
    main: Schema.NullOr(Schema.String),
  }),
]);
export type CadConflict = typeof CadConflict.Type;

/** The first place where the temporary branch is not what the batch should have made of it. */
export const CadMismatch = Schema.Struct({
  featureId: OnshapeFeatureId,
  name: Schema.String,
  /**
   * Where in the feature, such as `parameters.depth.expression`. Null when it is no single field, as
   * when the whole feature is missing, extra or in another place.
   */
  field: Schema.NullOr(Schema.String),
  /** Both are left out for lists and objects, and where that side has nothing. */
  expected: Schema.optionalKey(Schema.Json),
  actual: Schema.optionalKey(Schema.Json),
});
export type CadMismatch = typeof CadMismatch.Type;

/** What else a merge changes, because it uses a Variable Studio with new values. Names of tabs. */
export const CadOtherTabs = Schema.Struct({
  /** Each was rebuilt on the branch, and nothing in it broke. */
  partStudios: Schema.Array(Schema.String),
  /** Part Studios with hidden features. Older batches also listed the assemblies here. */
  notChecked: Schema.Array(Schema.String),
  /** Only checked for lost parts of the open Part Studio. */
  assemblies: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Part Studios with new warnings. */
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CadOtherTabs = typeof CadOtherTabs.Type;

/** How far a part went that nobody moved. */
export const CadPieceMove = Schema.Struct({
  name: Schema.String,
  millimeters: Schema.Finite,
  degrees: Schema.Finite,
});
export type CadPieceMove = typeof CadPieceMove.Type;

export const CadBatchFailure = Schema.Union([
  /** Some changes failed or were refused. Such a branch is never offered for merge. */
  Schema.TaggedStruct("rebuild-failed", { problems: Schema.Array(CadFeatureProblem) }),
  /**
   * New values in a Variable Studio broke features of another Part Studio that uses it. Without any
   * `problems` it could not be looked at, and applying the same draft again tries once more.
   */
  Schema.TaggedStruct("other-part-studio", {
    name: Schema.String,
    problems: Schema.Array(CadFeatureProblem),
  }),
  /** Onshape answered, and refused. */
  Schema.TaggedStruct("rejected", {
    step: Schema.Literals([
      "create-branch",
      "variables",
      "operation",
      "place",
      "hold",
      "look",
      "check",
      "merge",
      "discard",
    ]),
    /** Set for the `operation` step only. */
    operationIndex: Schema.NullOr(NonNegativeInt),
    status: Schema.Int,
    message: Schema.NullOr(Schema.String),
  }),
  /**
   * The draft is a part that was never merged, and by now somebody has added features to the Part Studio
   * it goes to. Weaver never adds a whole part to someone else's.
   */
  Schema.TaggedStruct("target-not-empty", { featureCount: NonNegativeInt }),
  /**
   * Holding the new parts would do something else to the robot too, or nobody can tell. Main is as it was, and
   * without holding them they can be sent all the same.
   */
  Schema.TaggedStruct("holds-change-others", {
    /** The new parts that were to be held. */
    parts: Schema.Array(Schema.String),
    moved: Schema.Array(CadPieceMove),
    /** Pieces and mates that are not as they were in another way, or that came or went. */
    changed: Schema.Array(Schema.String),
    /** Onshape did not say enough to be sure. The lists are empty then. */
    isUnreadable: Schema.Boolean,
  }),
  Schema.TaggedStruct("onshape", {
    error: OnshapeError,
    /**
     * What it stopped. While `checking`, every change is on the branch and only the check could not
     * run. Applying the same draft again goes on from there.
     */
    during: Schema.Literals(["applying", "checking", "merging"]),
  }),
  Schema.TaggedStruct("stopped", {
    reason: Schema.Literals([
      /** Main's rollback bar is not at the end, so features after it cannot be checked. */
      "rolled-back",
      /** Someone else deleted the temporary branch. */
      "branch-missing",
      /** Someone else edited the temporary branch. */
      "branch-changed",
      /** Onshape took a write and still answers from before it. Applying the same draft again starts anew. */
      "not-confirmed",
      /** Onshape accepted every step, but the branch does not match the draft. */
      "unexpected-result",
      /**
       * Onshape's feature list left out which geometry some picks refer to, as it sometimes does.
       * Applying the same draft again reads it once more.
       */
      "picks-unreadable",
      /** An edited feature has a pick that names nothing, and Onshape has none to match it. */
      "pick-missing",
      /** A version of Weaver for another version of Onshape's API began this, and only it could go on. */
      "other-app",
      /**
       * New features between others need moves of the rollback bar, and Onshape allows too few for now. Found
       * before any of them is sent. Applying the same draft again counts them anew.
       */
      "too-few-bar-moves",
      /** The assembly that parts were placed on is gone. */
      "assembly-missing",
      /** Onshape does not have a placed part any more, named by `part`. */
      "placed-part-gone",
      /** Weaver cannot tell which of Onshape's parts it is. */
      "placed-part-unclear",
      /** The assembly has that part at that very place already, such as from an earlier send. */
      "already-placed",
      /**
       * An insert got no answer, and by now the assembly in main has more of that part than before it. That can
       * be a teammate's, or this one by a merge in Onshape. Applying again after a look goes on.
       */
      "maybe-placed",
      /** The user has the same part twice at the same place. */
      "placed-twice",
      /** What `part` was to be held to is gone from the assembly, or is another part by now. */
      "hold-target-gone",
    ]),
    /** The name of the placed part it is about. */
    part: Schema.optionalKey(Schema.String),
    /** For `too-few-bar-moves`: how many trying again takes, and how many Onshape allows. */
    barMoves: Schema.optionalKey(Schema.Struct({ needed: NonNegativeInt, left: NonNegativeInt })),
    /**
     * For `unexpected-result` and `branch-changed`, unless only the rollback bar is off or the change is in
     * another tab.
     */
    mismatch: Schema.optionalKey(CadMismatch),
  }),
]);
export type CadBatchFailure = typeof CadBatchFailure.Type;

const mergedFields = {
  /** The main the merge really used, null when Onshape's answer was lost. */
  mergedInto: Schema.NullOr(OnshapeMicroversionId),
  /** Main after the merge. */
  microversionId: OnshapeMicroversionId,
  /**
   * Main may hold more or less than what was checked: someone saved main or the branch around the
   * merge, or Onshape's answer was lost.
   */
  unchecked: Schema.Boolean,
  /**
   * Features and tabs that someone else changed in main right before the merge, which then changed them again, by
   * name. Absent says nothing: nobody may have saved, or it could not be read, or it is something else that is lost.
   */
  overwritten: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Main does not have all names and colors that were sent, or did not show them. The draft has them still. */
  lacksLooks: Schema.optionalKey(Schema.Literal(true)),
  /** Whether the new parts are held in main as they were on the branch, and nothing else changed, is not sure. */
  lacksHolds: Schema.optionalKey(Schema.Literal(true)),
};

/** What a send does to the assemblies of the same document that use this Part Studio. */
export const CadAssemblyCheck = Schema.Struct({
  /** Parts that main's assemblies have and the branch's no longer do. Their copies stay there without one. */
  lostParts: Schema.Array(
    Schema.Struct({
      assembly: Schema.String,
      /** Null when Onshape gives the copies no name. */
      part: Schema.NullOr(Schema.String),
      copies: NonNegativeInt,
    }),
  ),
  /** False when an assembly could not be read, so it may lose parts too. */
  isComplete: Schema.Boolean,
});
export type CadAssemblyCheck = typeof CadAssemblyCheck.Type;

/**
 * What a send takes away in Onshape although the draft still shows it here. Only when nobody could compare the whole
 * shape.
 */
export const CadOtherPartsGone = Schema.Struct({
  /** The ones that are gone for certain, as they are called here. */
  names: Schema.Array(Schema.String),
  /** How many more are missing that nobody can name. Null when Onshape's parts or the draft's are not known. */
  uncheckedCount: Schema.NullOr(NonNegativeInt),
  /**
   * The send has no deletion, and Onshape simply has fewer solids than before. That can be on purpose, as when two are
   * joined.
   */
  fewer: Schema.optionalKey(Schema.Literal(true)),
});
export type CadOtherPartsGone = typeof CadOtherPartsGone.Type;

/** One part of an assembly that is not as it was. */
export const CadPieceChange = Schema.Struct({
  /** As in `pieceId`. */
  pieceId: Schema.String,
  name: Schema.String,
  /** `replaced` is another part or another version of it at the same place, or none any more. */
  change: Schema.Literals(["added", "gone", "moved", "replaced"]),
});
export type CadPieceChange = typeof CadPieceChange.Type;

/** The names and colors on the checked branch. */
export const CadLooksCheck = Schema.Struct({
  /** Missing parts could be due to a shape or face information that was not available. */
  incomplete: Schema.optionalKey(Schema.Literal(true)),
  count: NonNegativeInt,
  /** Parts that Onshape does not have, or that could not be told apart. A merge leaves these as they are. */
  missing: Schema.Array(
    Schema.Struct({ madeBy: OnshapeFeatureId, nth: NonNegativeInt, name: Schema.String }),
  ),
});
export type CadLooksCheck = typeof CadLooksCheck.Type;

/** What became of the placed parts on the branch. Each is the right part at the right place there. */
export const CadPlacedCheck = Schema.Struct({
  count: NonNegativeInt,
  /** How many parts the assembly has besides. */
  others: NonNegativeInt,
  /** What others changed on the assembly since the user's last sync. */
  changedSinceSync: Schema.Array(CadPieceChange),
  /**
   * Names of placed parts that may look different in Onshape than on the robot here: the draft changes them and
   * this computer could not build all of it, or they came out in another size.
   */
  maybeDifferent: Schema.Array(Schema.String),
  /** What this send does to other parts, such as moving one by its mates. */
  alsoChanged: Schema.Array(CadPieceChange),
  /**
   * The new parts that are held to another one now, as a group in Onshape, which changed nothing else. `moved` is
   * what the rest of the send moved, by a new size, and the user has to look at. Absent when none is held.
   */
  held: Schema.optionalKey(
    Schema.Struct({ count: NonNegativeInt, moved: Schema.Array(CadPieceMove) }),
  ),
});
export type CadPlacedCheck = typeof CadPlacedCheck.Type;

export const CadBatchState = Schema.Union([
  /** Planned; Onshape has received nothing. */
  Schema.TaggedStruct("draft", {}),
  Schema.TaggedStruct("applying", { appliedOperations: NonNegativeInt }),
  Schema.TaggedStruct("checking", {}),
  /** Stopped before touching main. */
  Schema.TaggedStruct("conflicted", { conflicts: Schema.Array(CadConflict) }),
  /**
   * `problems` holds only warnings and features that were broken before. A warning can also be Weaver's
   * own: a reference it cannot judge, such as a change that Onshape may not have taken.
   */
  Schema.TaggedStruct("ready-to-merge", {
    problems: Schema.Array(CadFeatureProblem),
    /** Absent when there is nothing to say, and in a batch of an older version. */
    assemblies: Schema.optionalKey(CadAssemblyCheck),
    /** Absent when only the picked parts are gone, or nothing was deleted. */
    otherPartsGone: Schema.optionalKey(CadOtherPartsGone),
    /** Absent when the send changes nothing outside this Part Studio. */
    alsoChanges: Schema.optionalKey(CadOtherTabs),
    /** Absent when no parts were placed. */
    placed: Schema.optionalKey(CadPlacedCheck),
    /** Absent when the send changes nothing in the Part Studio, and in a batch of an older version. */
    shape: Schema.optionalKey(CadShapeCheck),
    /** Absent when no part gets a name or a color. */
    looks: Schema.optionalKey(CadLooksCheck),
  }),
  /** Saved before the merge is sent, so a restart knows to look for its result. */
  Schema.TaggedStruct("merging", {}),
  /** Main has the changes, and its features have not been read back yet. */
  Schema.TaggedStruct("merged-unverified", mergedFields),
  /** Main has the changes, and everything that rebuilt before still does. */
  Schema.TaggedStruct("merged", mergedFields),
  /** Main has the changes, and features in it that worked before now fail. */
  Schema.TaggedStruct("merged-broken", {
    ...mergedFields,
    problems: Schema.Array(CadFeatureProblem),
  }),
  /** Main does not have the changes. */
  Schema.TaggedStruct("failed", { failure: CadBatchFailure }),
  /** Contact was lost partway. What landed is unknown until Onshape is read again. */
  Schema.TaggedStruct("interrupted", { during: Schema.Literals(["applying", "merging"]) }),
  Schema.TaggedStruct("discarded", {
    /** A merge's answer was lost and main has changed since, so main may hold part of this batch. */
    mayBeInMain: Schema.Boolean,
  }),
]);
export type CadBatchState = typeof CadBatchState.Type;

/** Why a send that was to merge by itself waits for the user. Only the most serious one, to say it first. */
export const CadAskReason = Schema.Literals([
  /** A deletion took away a part that the draft still shows, or nobody could tell. */
  "parts-gone",
  /** An assembly would lose a part, or could not be read. */
  "assembly",
  "shape-differs",
  /** A new hole whose place nobody could compare. */
  "hole",
  /** A feature has a new warning, still fails after it was edited, or nobody knows how it is. */
  "feature",
  /** What others changed on the robot, or what this moves there. */
  "robot",
  /** A placed part can look different in Onshape than here. */
  "placed-part",
  /** The check of names and colors is missing or incomplete. */
  "look",
  /** Another tab has a new warning or could not be checked in full. */
  "other-tabs",
  /**
   * Others changed this Part Studio since the last sync, and nobody has seen both together. `names` are theirs.
   * Only when there is no other reason.
   */
  "others-changed",
  /** Others were in the document, and can have named the same part. */
  "same-look",
  /** Somebody else may have worked on the temporary branch. */
  "branch",
  /** An earlier merge got no answer. */
  "earlier-merge",
  /** Main changed again and again while Weaver checked. */
  "main-keeps-moving",
  /** A placed part was moved or taken back after the click. */
  "places-changed",
  /** The merge could not begin, or a later version has another reason. */
  "unknown",
]);
export type CadAskReason = typeof CadAskReason.Type;

export const CadBatchId = TrimmedNonEmptyString.pipe(Schema.brand("CadBatchId"));
export type CadBatchId = typeof CadBatchId.Type;

export const CadBatch = Schema.Struct({
  /** Newly broken features found on Main, possibly from an earlier Send in this part. */
  brokenSizes: Schema.optionalKey(
    Schema.Struct({
      batchId: CadBatchId,
      features: Schema.Array(Schema.String),
    }),
  ),
  batchId: CadBatchId,
  plan: CadPlan,
  state: CadBatchState,
  /** The temporary branch this batch created, null while there is none. The only workspace it may delete. */
  branchWorkspaceId: Schema.NullOr(OnshapeWorkspaceId),
  /** The main microversion the branch was made from and checked against, null while there is no branch. */
  checkedAgainst: Schema.NullOr(OnshapeMicroversionId),
  /** The branch as it passed its check, null until it has. Names what a merge would bring in. */
  checkedBranch: Schema.NullOr(OnshapeMicroversionId),
  /** File of the checked shape, while available. A preview can already be showing exactly these bytes. */
  checkedModelId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Temporary branches replaced because main moved. Apply waits until discard has removed them. */
  replacedBranchIds: Schema.Array(OnshapeWorkspaceId),
  /**
   * An earlier merge got no answer, and main has changed since, so main may hold some of these changes
   * already. Absent once that is settled. A merge that is still open says so by its state.
   */
  mayBeInMain: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The click that sent it was also the yes to its merge: once the check finds nothing to decide, it goes on by
   * itself. An interrupted check waits for an explicit Continue. A decision or Stop ends the agreement.
   * A merged batch keeps it.
   */
  agreed: Schema.optionalKey(
    Schema.Struct({
      /** What was no reason to ask, and is said beside the result: nobody compared the shape with the preview. */
      isShapeUnsure: Schema.optionalKey(Schema.Literal(true)),
      /** Nobody knows whether a part is missing either, as when Onshape did not list them. */
      arePartsUnchecked: Schema.optionalKey(Schema.Literal(true)),
      /** How many features the send did not touch have the same problem as before it. */
      stillFailing: Schema.optionalKey(NonNegativeInt),
      alsoChanges: Schema.optionalKey(CadOtherTabs),
      /** The requested names, or the feature names for changes of color alone. */
      missingLooks: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  /** Only while it is ready, and only after a send with `agreed`. */
  asks: Schema.optionalKey(
    Schema.Struct({ reason: CadAskReason, names: Schema.Array(Schema.String) }),
  ),
  /**
   * After a merge, for as long as Weaver goes on by itself: it reads whether main holds what was sent, or brings
   * the local copy, the assembly and the temporary branches up to date. Absent once it has stopped, for whatever
   * reason. A restart publishes restoring only while it finishes a verified merge.
   */
  finishing: Schema.optionalKey(Schema.Literals(["checking", "updating", "restoring"])),
  /** Only in memory, and only until the first send finishes or needs a decision. */
  queuedRevision: Schema.optionalKey(NonNegativeInt),
  /** The original send still takes another click while reading main back. */
  canQueue: Schema.optionalKey(Schema.Literal(true)),
  /** After a merge, while the server still has the shape of the temporary branch to look at. */
  hasBranchShape: Schema.optionalKey(Schema.Literal(true)),
  /** It goes on to the merge without the shape of the temporary branch, so there is none to look at. */
  isUnseen: Schema.optionalKey(Schema.Literal(true)),
  /** Onshape's id for each added feature sent so far, by placeholder. */
  featureIds: Schema.Record(OnshapeFeatureId, OnshapeFeatureId),
  createdAt: IsoDateTime,
});
export type CadBatch = typeof CadBatch.Type;

/** What the user was looking at when they clicked, so that an old view cannot act on a newer batch. */
export const CadSeenBatch = Schema.Struct({
  state: Schema.Literals([
    "draft",
    "applying",
    "checking",
    "conflicted",
    "ready-to-merge",
    "merging",
    "merged-unverified",
    "merged",
    "merged-broken",
    "failed",
    "interrupted",
    "discarded",
  ] satisfies ReadonlyArray<CadBatchState["_tag"]>),
  checkedBranch: CadBatch.fields.checkedBranch,
  /** Every branch a Discard would delete. */
  branchWorkspaceId: CadBatch.fields.branchWorkspaceId,
  replacedBranchIds: CadBatch.fields.replacedBranchIds,
});
export type CadSeenBatch = typeof CadSeenBatch.Type;
