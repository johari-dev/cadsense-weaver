import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  CadBatch,
  CadBatchId,
  CadConflict,
  CadDraft,
  CadDraftVersion,
  CadDraftVersionSummary,
  CadOperation,
  CadPartLook,
  CadVariableChange,
  CadSeenBatch,
} from "./cadBatch.ts";
import { CadManifest, OnshapeMicroversionId } from "./cadDocument.ts";
import * as CadDrive from "./cadDrive.ts";
import { CadLocalRebuild, CadLocalResult } from "./cadLocalRebuild.ts";
import {
  CadMilestone,
  CadMilestoneDraft,
  CadMilestoneId,
  CadMilestoneName,
  CadRequestState,
} from "./cadMilestone.ts";
import { CadAssembly, CadAssemblyStatus } from "./cadAssembly.ts";
import { CadAssemblyModelFile, CadModelFile, CadModelSource } from "./cadModel.ts";
import { OnshapeError, OnshapeSession } from "./cadOnshape.ts";
import {
  CadPlacedOn,
  CadBoughtAnswer,
  CadBoughtPart,
  CadPlacing,
  CadPlacingEdit,
} from "./cadPlacing.ts";

export const CAD_WS_METHODS = {
  subscribeSession: "cad.subscribeSession",
  preloadAssembly: "cad.preloadAssembly",
  readLink: "cad.readLink",
  openLink: "cad.openLink",
  importPartStudio: "cad.importPartStudio",
  startPart: "cad.startPart",
  setTarget: "cad.setTarget",
  sync: "cad.sync",
  readDraft: "cad.readDraft",
  updateDraft: "cad.updateDraft",
  readHistory: "cad.readHistory",
  readDraftVersion: "cad.readDraftVersion",
  saveMilestone: "cad.saveMilestone",
  readMilestone: "cad.readMilestone",
  restoreMilestone: "cad.restoreMilestone",
  subscribeMilestones: "cad.subscribeMilestones",
  subscribeRequests: "cad.subscribeRequests",
  subscribeLocalCopy: "cad.subscribeLocalCopy",
  subscribeLocalRebuild: "cad.subscribeLocalRebuild",
  rebuildMilestone: "cad.rebuildMilestone",
  apply: "cad.apply",
  merge: "cad.merge",
  checkMerge: "cad.checkMerge",
  discard: "cad.discard",
  stopSend: "cad.stopSend",
  subscribeBatch: "cad.subscribeBatch",
  readModel: "cad.readModel",
  openAssembly: "cad.openAssembly",
  syncAssembly: "cad.syncAssembly",
  cancelAssembly: "cad.cancelAssembly",
  readAssembly: "cad.readAssembly",
  readAssemblyThumbnail: "cad.readAssemblyThumbnail",
  readAssemblyModel: "cad.readAssemblyModel",
  subscribeAssembly: "cad.subscribeAssembly",
  subscribeDrive: "cad.subscribeDrive",
  reviewDrive: "cad.reviewDrive",
  updatePlacing: "cad.updatePlacing",
  stepPlacing: "cad.stepPlacing",
  subscribePlacing: "cad.subscribePlacing",
  loadBoughtPart: "cad.loadBoughtPart",
  forgetBoughtPart: "cad.forgetBoughtPart",
  subscribeBoughtParts: "cad.subscribeBoughtParts",
} as const;

/** This build has the method but not the feature behind it. */
export class CadNotAvailableError extends Schema.TaggedError<CadNotAvailableError>()(
  "CadNotAvailableError",
  {},
) {
  override get message() {
    return "This CAD action is not available yet.";
  }
}

/** The request could not be carried out for this thread. Nothing was changed. */
export class CadRequestError extends Schema.TaggedError<CadRequestError>()("CadRequestError", {
  /** Only a user sync can ask which of two edits to keep. Neither copy has changed yet. */
  syncHistoryAt: Schema.optionalKey(OnshapeMicroversionId),
  syncConflict: Schema.optionalKey(
    Schema.Struct({
      microversionId: OnshapeMicroversionId,
      conflicts: Schema.Array(CadConflict),
    }),
  ),
  reason: Schema.Literals([
    "not-a-document",
    "company-address",
    "no-access",
    "saved-version",
    "no-tab",
    "no-cad",
    "not-a-part-studio",
    "not-an-assembly",
    "no-assembly",
    "places-changed",
    "unknown-placed-part",
    "not-placeable",
    "not-holdable",
    "placed-part-gone",
    "no-version",
    "tab-not-in-version",
    "versions-on-branches",
    "has-configurations",
    "of-this-document",
    "no-such-part",
    "no-shape",
    "too-many-parts",

    "assembly-elsewhere",
    "no-part-studio",
    "no-local-copy",
    "not-in-onshape",
    "already-in-onshape",
    "has-a-cad",
    "draft-has-edits",
    "shared-table-changed",
    "draft-changed",
    "unknown-feature",
    "invalid-edit",
    "unknown-version",
    "unknown-milestone",
    "milestone-of-older-base",
    "main-keeps-changing",
    "storage-failed",
    "project-failed",
    "no-model",
    "reordered",
    "nothing-to-apply",
    "draft-of-other-app",
    "batch-of-other-app",
    "already-merged",
    "edited-since-merge",
    "batch-in-progress",
    "batch-not-ready",
    "batch-changed",
  ]),
}) {
  override get message() {
    switch (this.reason) {
      case "not-a-document":
        return "This is not the link of an Onshape document.";
      case "company-address":
        return "Only links that begin with cad.onshape.com can be opened yet.";
      case "no-access":
        return "The signed-in Onshape account cannot open this link, or what it leads to was deleted.";
      case "saved-version":
        return "This link is of a saved version. Open the document in Onshape and copy the link from there.";
      case "no-tab":
        return "This link is of a whole document. Open the tab in Onshape and copy the link from there.";
      case "no-cad":
        return "This link leads to no assembly and no Part Studio.";
      case "not-a-part-studio":
        return "This link does not open an Onshape Part Studio.";
      case "not-an-assembly":
        return "This link does not open an Onshape assembly.";
      case "no-part-studio":
        return "The assembly's document has no Part Studio. Add an empty one in Onshape, then send again.";
      case "no-assembly":
        return "No assembly is open in this thread.";
      case "places-changed":
        return "The placed parts changed since you last read them. Read them again and retry.";
      case "unknown-placed-part":
        return "No placed part has this id. It may have been taken back, or it is in Onshape already.";
      case "not-placeable":
        return "This cannot be placed. A part is of the assembly's own document or at a fixed version, without configurations, and a place only turns and moves it.";
      case "not-holdable":
        return "A new part can only be held to one part of the open assembly itself that is shown, and that no group or pattern has.";
      case "placed-part-gone":
        return "The draft no longer makes a part that is placed on the assembly. Take it back, or bring the part back.";

      case "no-version":
        return "This document has no version, so its parts can still change. Its owner has to make one.";
      case "versions-on-branches":
        return "This document has versions on several branches. Copy the link of the version that is meant.";
      case "tab-not-in-version":
        return "This tab is newer than the version of its document.";
      case "has-configurations":
        return "Parts with configurations cannot be placed yet.";
      case "of-this-document":
        return "This part is in the assembly's own document, so it is not a bought one.";
      case "no-such-part":
        return "This link leads to no solid part.";
      case "no-shape":
        return "Onshape lists this part and gave no shape for it. Trying again later can help.";
      case "too-many-parts":
        return "Too many parts are loaded already. Remove some first.";

      case "assembly-elsewhere":
        return "The open part and the assembly are not in the same Onshape document and workspace.";
      case "no-local-copy":
        return "Import a Part Studio into this thread first.";
      case "not-in-onshape":
        return "This part is only on this computer. It is not in Onshape yet.";
      case "already-in-onshape":
        return "This part already belongs to a Part Studio in Onshape.";
      case "has-a-cad":
        return "This thread has a part or an assembly by now, which stays.";
      case "draft-has-edits":
        return "The draft has edits that this would discard.";
      case "shared-table-changed":
        return "The parts use different versions of a shared Variable Studio. Sync would drop edits.";
      case "draft-changed":
        return "The draft changed since you last read it. Read it again and retry.";
      case "unknown-feature":
        return "The edit names a feature the draft does not have.";
      case "invalid-edit":
        return "The edit does not fit the draft's feature list.";
      case "unknown-version":
        return "This version of the draft is no longer available.";
      case "unknown-milestone":
        return "This milestone could not be found.";
      case "milestone-of-older-base":
        return "The Part Studio was synced or imported since this milestone. Going back to it would undo what changed in Onshape.";
      case "main-keeps-changing":
        return "The Part Studio kept changing while it was being read. Try again.";
      case "storage-failed":
        return "The local copy could not be read or saved on this computer.";
      case "project-failed":
        return "It could be opened, but no project could be made for it on this computer.";
      case "no-model":
        return "This model is not ready to view.";
      case "reordered":
        return "The draft moves an existing feature, which Onshape's API cannot do. Move it back, or delete it and add a new one.";
      case "nothing-to-apply":
        return "The draft has no changes to send.";
      case "draft-of-other-app":
        return "Another version of Weaver read this Part Studio, and it has changed in Onshape since. Save a milestone to keep your changes to look at, then sync.";
      case "batch-of-other-app":
        return "Another version of Weaver sent these changes, and Onshape has changed since. Discard them, then send again.";
      case "already-merged":
        return "This draft's changes were already merged. Sync before sending again.";
      case "edited-since-merge":
        return "Earlier changes of this draft were already merged. Syncing drops any edits made after them.";
      case "batch-in-progress":
        return "Merge or discard the current batch first.";
      case "batch-changed":
        return "These changes have moved on since you last saw them. Look at them again before you decide.";
      case "batch-not-ready":
        return "This batch cannot do that in its current state.";
    }
  }
}

/** A new part can only go to a Part Studio without features. Nothing was changed. */
export class CadTargetNotEmptyError extends Schema.TaggedError<CadTargetNotEmptyError>()(
  "CadTargetNotEmptyError",
  { featureCount: NonNegativeInt },
) {
  override get message() {
    return "That Part Studio is not empty.";
  }
}

/** For calls that only touch this machine. */
export const CadLocalError = Schema.Union([CadNotAvailableError, CadRequestError]);
export type CadLocalError = typeof CadLocalError.Type;

/** For calls that may contact Onshape. */
export const CadError = Schema.Union([
  CadNotAvailableError,
  CadRequestError,
  CadTargetNotEmptyError,
  OnshapeError,
]);
export type CadError = typeof CadError.Type;

const localError = Schema.Union([CadLocalError, EnvironmentAuthorizationError]);
const error = Schema.Union([CadError, EnvironmentAuthorizationError]);

/** Every CAD call is about one thread, which has at most one local copy. */
export const CadThreadInput = Schema.Struct({ threadId: ThreadId });
export type CadThreadInput = typeof CadThreadInput.Type;

const discardFields = {
  /**
   * The draft revision whose edits the user agreed to lose. Without it, replacing a draft that has
   * edits, or versions that undo or redo leads to, fails with `draft-has-edits`. An edit made since, even mid-sync, fails with `draft-changed`.
   */
  discardRevision: Schema.optionalKey(NonNegativeInt),
};

const emptyFields = {
  /** For a link that must not take the place of anything. Refused with `has-a-cad` once the thread has one. */
  onlyIfEmpty: Schema.optionalKey(Schema.Boolean),
};

export const CadImportInput = Schema.Struct({
  ...CadThreadInput.fields,
  /** The Part Studio's address in Onshape. */
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  ...emptyFields,
  ...discardFields,
  /**
   * For a part that the user has only clicked in the assembly: what they saw then. Refused with `draft-changed`
   * unless `draft` is the revision of the open part, null for none. Keeps other tabs of the same workspace.
   * Refused with `draft-has-edits` if work would be lost, or `places-changed` when placement changed. Returns once the features are here, and the shape follows.
   */
  onlyOver: Schema.optionalKey(
    Schema.Struct({
      draft: Schema.NullOr(NonNegativeInt),
      placing: Schema.Struct({ on: CadPlacedOn, revision: NonNegativeInt }),
    }),
  ),
});
export type CadImportInput = typeof CadImportInput.Type;

/** A pasted link, or the last robot at desktop startup or after a long pause. */
export const CadPreloadAssemblyInput = Schema.Struct({
  url: Schema.optionalKey(CadImportInput.fields.url),
});
export type CadPreloadAssemblyInput = typeof CadPreloadAssemblyInput.Type;

export const CadReadLinkInput = Schema.Struct({ url: CadImportInput.fields.url });
export type CadReadLinkInput = typeof CadReadLinkInput.Type;

export const CadOpenLinkInput = Schema.Struct({
  ...CadThreadInput.fields,
  /** Of a tab, as `readLink` gives it. */
  url: CadImportInput.fields.url,
  /** Of the document, as `readLink` gives it, for a new project. */
  name: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
});
export type CadOpenLinkInput = typeof CadOpenLinkInput.Type;

/** A name in Onshape, on one line and short enough to be a project's. Null when nobody knows it. */
const LinkName = Schema.NullOr(Schema.String);
/** What a link leads to. Each `url` opens the tab as it is now. */
export const CadLink = Schema.Union([
  Schema.TaggedStruct("tab", {
    url: Schema.String,
    /** Of the document. */
    name: LinkName,
    /** Onshape says that this account cannot change the document. */
    isViewOnly: Schema.Boolean,
    /** The link asks for other sizes than the default ones, which are all that can be opened. */
    hasConfiguration: Schema.Boolean,
  }),
  /** The link names no tab, and there are several to choose from, in the document's order. */
  Schema.TaggedStruct("document", {
    name: LinkName,
    isViewOnly: Schema.Boolean,
    tabs: Schema.Array(
      Schema.Struct({
        url: Schema.String,
        name: Schema.String,
        kind: Schema.Literals(["assembly", "part-studio"]),
      }),
    ),
  }),
  /**
   * The link is of a saved state, which cannot be opened. `mainUrl` is the same tab in the document's main
   * workspace as it is now. That can lack the tab, when the version was saved on a branch.
   */
  Schema.TaggedStruct("version", { mainUrl: Schema.String, name: LinkName }),
]);
export type CadLink = typeof CadLink.Type;

export const CadOpenAssemblyInput = Schema.Struct({
  ...CadThreadInput.fields,
  /** The assembly's address in Onshape. */
  url: CadImportInput.fields.url,
  ...emptyFields,
  /**
   * Answers once there is something to show, and not as soon as the pieces are known. Whoever gives up before
   * that takes the assembly away again.
   */
  untilShown: Schema.optionalKey(Schema.Boolean),
  /** A chat can stop its own opening before it learns the saved revision. */
  openingId: Schema.optionalKey(Schema.NonEmptyString),
});
export type CadOpenAssemblyInput = typeof CadOpenAssemblyInput.Type;

export const CadStartPartInput = Schema.Struct({
  ...CadThreadInput.fields,
  ...discardFields,
});
export type CadStartPartInput = typeof CadStartPartInput.Type;

export const CadSetTargetInput = Schema.Struct({
  ...CadThreadInput.fields,
  /** The draft the user reviewed. */
  revision: NonNegativeInt,
  /** The address of an empty Part Studio in Onshape. */
  url: CadImportInput.fields.url,
});
export type CadSetTargetInput = typeof CadSetTargetInput.Type;

export const CadSyncInput = Schema.Struct({
  /** Fit unsent edits on main. A choice applies only to conflicts on these two versions. */
  keep: Schema.optionalKey(
    Schema.Struct({
      revision: NonNegativeInt,
      /** Only the older versions may be left behind, and only on this main. */
      restartHistoryAt: Schema.optionalKey(OnshapeMicroversionId),
      resolution: Schema.optionalKey(
        Schema.Struct({
          microversionId: OnshapeMicroversionId,
          use: Schema.Literals(["main", "local"]),
        }),
      ),
    }),
  ),
  ...CadThreadInput.fields,
  ...discardFields,
});
export type CadSyncInput = typeof CadSyncInput.Type;

/** Applies the operations in order, all or none. */
export const CadUpdateDraftInput = Schema.Struct({
  ...CadThreadInput.fields,
  revision: NonNegativeInt,
  operations: Schema.Array(CadOperation),
  /** One document history step, by itself. undo-part takes the selected tab's last edit. */
  step: Schema.optionalKey(Schema.Literals(["undo", "redo", "undo-part"])),
  /** Every changed value the draft has afterwards. Without it they stay as they are. */
  variableChanges: Schema.optionalKey(Schema.Array(CadVariableChange)),
  /** The same for the names and colors of parts. */
  partLooks: Schema.optionalKey(Schema.Array(CadPartLook)),
});
export type CadUpdateDraftInput = typeof CadUpdateDraftInput.Type;

export const CadReadDraftVersionInput = Schema.Struct({
  ...CadThreadInput.fields,
  revision: NonNegativeInt,
});
export type CadReadDraftVersionInput = typeof CadReadDraftVersionInput.Type;

export const CadSaveMilestoneInput = Schema.Struct({
  ...CadThreadInput.fields,
  /** The draft the user was looking at. Another one fails with `draft-changed`. */
  revision: NonNegativeInt,
  name: CadMilestoneName,
});
export type CadSaveMilestoneInput = typeof CadSaveMilestoneInput.Type;

export const CadReadMilestoneInput = Schema.Struct({
  ...CadThreadInput.fields,
  milestoneId: CadMilestoneId,
});
export type CadReadMilestoneInput = typeof CadReadMilestoneInput.Type;

export const CadRestoreMilestoneInput = Schema.Struct({
  ...CadReadMilestoneInput.fields,
  /** The draft the user was looking at. Another one fails with `draft-changed`. */
  revision: NonNegativeInt,
});
export type CadRestoreMilestoneInput = typeof CadRestoreMilestoneInput.Type;

export const CadUpdateDraftResult = Schema.Struct({ revision: NonNegativeInt });
export type CadUpdateDraftResult = typeof CadUpdateDraftResult.Type;

/** What changed in the local copy, small enough to send on every edit. The draft itself comes from `readDraft`. */
export const CadLocalCopyStatus = Schema.Struct({
  /** Null until the user imports or starts a part. */
  copy: Schema.NullOr(
    Schema.Struct({
      /** Null for a part that was started here and has never been in Onshape. */
      onshape: Schema.NullOr(
        Schema.Struct({
          name: CadManifest.fields.name,
          source: CadManifest.fields.source,
          syncedAt: CadManifest.fields.syncedAt,
          /** Nothing of the part is merged, so it can still go elsewhere. Missing from an older server. */
          canMove: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      draftRevision: NonNegativeInt,
      operationCount: NonNegativeInt,
      /** When an agent last changed the draft, missing if never since it was synced or started. */
      agentEditedAt: Schema.optionalKey(IsoDateTime),
      workingFilesProblem: CadDraft.fields.workingFilesProblem,
      /** False when Onshape did not say which features made this copy's faces. The copy itself is complete. */
      faceMakersKnown: Schema.Boolean,
      /** Sibling names can arrive after the shape, without a new draft revision. */
      tableUsersKnown: Schema.optionalKey(Schema.Literal(true)),
      /** Syncing only the shape of a saved copy. No pending import or sync can replace the draft. */
      readingShapeOnly: Schema.optionalKey(Schema.Boolean),
      /**
       * When Onshape's shape of this copy was stored. Another time means that it has to be asked for again,
       * also at the same version: after an import that failed, a sync brings it back. Null when it is not
       * here, or from before this was noted.
       */
      shapeStoredAt: Schema.NullOr(Schema.String),
      /** File of the synced shape, only when it belongs to this copy. */
      shapeModelId: Schema.optionalKey(Schema.String),
      /** How many parts Onshape lists and gave no shape for. Missing from an older server. */
      partsWithoutShape: Schema.optionalKey(NonNegativeInt),
      /**
       * The thread's robot shows a newer state of this part, which could not be brought up to it: there is
       * work in it that nobody sent, or Onshape could not be read.
       */
      isOlderThanRobot: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** The copy is being imported, synced or started. */
  syncing: Schema.Boolean,
});
export type CadLocalCopyStatus = typeof CadLocalCopyStatus.Type;

export const CadApplyInput = Schema.Struct({
  /** Explicit Take back click. The server supplies the inverse from its confirmed receipt. */
  undoSizeSend: Schema.optionalKey(CadBatchId),
  ...CadThreadInput.fields,
  /**
   * The draft the user reviewed. Without it, `placing` goes alone: no part of the assembly's own document is
   * open, so the server opens a Part Studio of it first. Never in the place of a part, unless `closes` says so.
   */
  revision: Schema.optionalKey(NonNegativeInt),
  /** The draft of an open part of another document, which the user agreed to close with all that is not merged. */
  closes: Schema.optionalKey(NonNegativeInt),
  /** The user's click is also the yes to the merge of just this, if the check finds nothing to decide. */
  mergesWhenClean: Schema.optionalKey(Schema.Boolean),
  /** Continue this interrupted send under its original agreement. Never starts a new send. */
  resumeSend: Schema.optionalKey(CadBatchId),
  /** Save this click for after this specific send has merged and refreshed the draft. */
  queueAfter: Schema.optionalKey(CadBatchId),
  /** The placed parts the user reviewed, to send them too. Any others fail with `places-changed`. */
  placing: Schema.optionalKey(
    Schema.Struct({ on: CadPlacing.fields.on, revision: CadPlacing.fields.revision }),
  ),
});
export type CadApplyInput = typeof CadApplyInput.Type;

export const CadBatchInput = Schema.Struct({ ...CadThreadInput.fields, batchId: CadBatchId });
export type CadBatchInput = typeof CadBatchInput.Type;

export const CadMergeInput = Schema.Struct({
  ...CadBatchInput.fields,
  /** `CadBatch.checkedBranch` of what the user confirmed. Any other fails with `batch-changed`. */
  checkedBranch: OnshapeMicroversionId,
});
export type CadMergeInput = typeof CadMergeInput.Type;

export const CadDiscardInput = Schema.Struct({
  ...CadBatchInput.fields,
  /** Fails with `batch-changed` when the batch is no longer this. */
  seen: CadSeenBatch,
});
export type CadDiscardInput = typeof CadDiscardInput.Type;

/** Sends the current session first, then every change. */
const CadSubscribeSessionRpc = Rpc.make(CAD_WS_METHODS.subscribeSession, {
  payload: Schema.Struct({}),
  success: OnshapeSession,
  error: localError,
  stream: true,
});

/** Who is signed in to Onshape. Served by `apps/server/src/cad/OnshapeBridge.ts`. */
export const CadSessionRpcGroup = RpcGroup.make(CadSubscribeSessionRpc);

/** Asks Onshape what a pasted link leads to, and changes nothing. A document it cannot describe has no name. */
const CadReadLinkRpc = Rpc.make(CAD_WS_METHODS.readLink, {
  payload: CadReadLinkInput,
  success: CadLink,
  error,
});

/**
 * Opens the assembly or Part Studio in the thread, and only then finds or makes the project of its document.
 * A link that does not open, or a call that ends before, leaves no project. The thread need not exist yet:
 * the caller starts it in the project of the answer. Each link gets a thread of its own.
 */
const CadOpenLinkRpc = Rpc.make(CAD_WS_METHODS.openLink, {
  payload: CadOpenLinkInput,
  success: Schema.Struct({ projectId: ProjectId }),
  error,
});

/** Links before a thread has anything open. Served by `apps/server/src/cad/links`. */
export const CadLinkRpcGroup = RpcGroup.make(
  CadReadLinkRpc,
  CadOpenLinkRpc,
  Rpc.make(CAD_WS_METHODS.preloadAssembly, { payload: CadPreloadAssemblyInput }),
);

export const CadReadModelInput = Schema.Struct({
  ...CadThreadInput.fields,
  source: CadModelSource,
});
export type CadReadModelInput = typeof CadReadModelInput.Type;

/** Returns once the local copy is saved. */
const CadImportPartStudioRpc = Rpc.make(CAD_WS_METHODS.importPartStudio, {
  payload: CadImportInput,
  error,
});

/**
 * Replaces the thread's local copy with an empty part that Onshape does not know. Never contacts
 * Onshape and needs no sign-in. Returns once it is saved.
 */
const CadStartPartRpc = Rpc.make(CAD_WS_METHODS.startPart, {
  payload: CadStartPartInput,
  error: localError,
});

/** Returns once the local copy is saved. Fails with `not-in-onshape` for a part started here. */
const CadSyncRpc = Rpc.make(CAD_WS_METHODS.sync, { payload: CadSyncInput, error });

const CadReadDraftRpc = Rpc.make(CAD_WS_METHODS.readDraft, {
  payload: CadThreadInput,
  success: CadDraft,
  error: localError,
});

const CadUpdateDraftRpc = Rpc.make(CAD_WS_METHODS.updateDraft, {
  payload: CadUpdateDraftInput,
  success: CadUpdateDraftResult,
  error: localError,
});

/** Newest first, starting with the current version. */
const CadReadHistoryRpc = Rpc.make(CAD_WS_METHODS.readHistory, {
  payload: CadThreadInput,
  success: Schema.Array(CadDraftVersionSummary),
  error: localError,
});

/**
 * To restore a version, read the draft, then the version, then send `updateDraft` the operations that
 * lead back to it with that draft's revision. In this order, a sync in between makes the restore fail.
 */
const CadReadDraftVersionRpc = Rpc.make(CAD_WS_METHODS.readDraftVersion, {
  payload: CadReadDraftVersionInput,
  success: CadDraftVersion,
  error: localError,
});

/** Sends the current status first, then every change. */
const CadSubscribeLocalCopyRpc = Rpc.make(CAD_WS_METHODS.subscribeLocalCopy, {
  payload: CadThreadInput,
  success: CadLocalCopyStatus,
  error: localError,
  stream: true,
});

const CadSaveMilestoneRpc = Rpc.make(CAD_WS_METHODS.saveMilestone, {
  payload: CadSaveMilestoneInput,
  success: CadMilestone,
  error: localError,
});

/**
 * To compare it with the draft, or with another one. While it can be gone back to, it is the draft
 * that this would give, on the present base. Afterwards it is as it was kept.
 */
const CadReadMilestoneRpc = Rpc.make(CAD_WS_METHODS.readMilestone, {
  payload: CadReadMilestoneInput,
  success: CadMilestoneDraft,
  error: localError,
});

/**
 * Makes the draft what it was at a milestone. The present is kept as a milestone first, unless there is
 * one of it already, so nothing is lost. If either fails, the draft stays as it is. Undo leads
 * back, or redo when the milestone was the version just before.
 */
const CadRestoreMilestoneRpc = Rpc.make(CAD_WS_METHODS.restoreMilestone, {
  payload: CadRestoreMilestoneInput,
  success: CadUpdateDraftResult,
  error: localError,
});

/** All of the thread's milestones, oldest first, then again after every change. */
const CadSubscribeMilestonesRpc = Rpc.make(CAD_WS_METHODS.subscribeMilestones, {
  payload: CadThreadInput,
  success: Schema.Array(CadMilestone),
  error: localError,
  stream: true,
});

/** The messages that changed the draft, oldest first, then again after every change. */
const CadSubscribeRequestsRpc = Rpc.make(CAD_WS_METHODS.subscribeRequests, {
  payload: CadThreadInput,
  success: Schema.Array(CadRequestState),
  error: localError,
  stream: true,
});

/** Import, sync and the draft. Served by `apps/server/src/cad/mirror`. */
export const CadMirrorRpcGroup = RpcGroup.make(
  CadImportPartStudioRpc,
  CadStartPartRpc,
  CadSyncRpc,
  CadReadDraftRpc,
  CadUpdateDraftRpc,
  CadReadHistoryRpc,
  CadReadDraftVersionRpc,
  CadSaveMilestoneRpc,
  CadReadMilestoneRpc,
  CadRestoreMilestoneRpc,
  CadSubscribeMilestonesRpc,
  CadSubscribeRequestsRpc,
  CadSubscribeLocalCopyRpc,
);

/**
 * Says where in Onshape a new part goes, or changes that, until its first merge. Only reads there. The
 * part keeps its features and history and gets a new revision, for `apply`. Refused while a batch is
 * open: discard that first, which deletes its branch in the old place.
 */
const CadSetTargetRpc = Rpc.make(CAD_WS_METHODS.setTarget, {
  payload: CadSetTargetInput,
  success: CadUpdateDraftResult,
  error,
});

/**
 * Returns once the batch is saved. Progress arrives on `subscribeBatch`. Fails with `not-in-onshape`
 * for a part started here.
 */
const CadApplyRpc = Rpc.make(CAD_WS_METHODS.apply, {
  payload: CadApplyInput,
  success: CadBatch,
  error,
});

/** Returns once `merging` is saved. Progress arrives on `subscribeBatch`. */
const CadMergeRpc = Rpc.make(CAD_WS_METHODS.merge, {
  payload: CadMergeInput,
  success: CadBatch,
  error,
});

/**
 * Takes back the yes of `mergesWhenClean`. The check still ends, and then the user has the choice as after any
 * other. Fails with `batch-not-ready` once the merge has begun.
 */
const CadStopSendRpc = Rpc.make(CAD_WS_METHODS.stopSend, {
  payload: CadBatchInput,
  success: CadBatch,
  error,
});

/** Finds out what became of a merge that was cut off or not read back. Never merges. */
const CadCheckMergeRpc = Rpc.make(CAD_WS_METHODS.checkMerge, {
  payload: CadBatchInput,
  success: CadBatch,
  error,
});

/** Drops the temporary branch and those it replaced. The draft keeps its edits, so a failed batch can be fixed and applied again. */
const CadDiscardRpc = Rpc.make(CAD_WS_METHODS.discard, {
  payload: CadDiscardInput,
  success: CadBatch,
  error,
});

/** Sends the thread's latest batch first, null when it has none, then each newer state. A slow reader skips to the newest. */
const CadSubscribeBatchRpc = Rpc.make(CAD_WS_METHODS.subscribeBatch, {
  payload: CadThreadInput,
  success: Schema.NullOr(CadBatch),
  error: localError,
  stream: true,
});

/** The target of a new part, apply, merge and discard. Served by `apps/server/src/cad/batch`. */
export const CadBatchRpcGroup = RpcGroup.make(
  CadSetTargetRpc,
  CadApplyRpc,
  CadMergeRpc,
  CadCheckMergeRpc,
  CadDiscardRpc,
  CadStopSendRpc,
  CadSubscribeBatchRpc,
);

/**
 * Fails with `no-model` when that source has none, as when a `local` one was replaced by a newer one. A batch's model is saved before the batch leaves
 * `checking`, if it could be read at all. It is dropped once the batch is merged or discarded, and
 * before the batch rebuilds on a new branch, so an earlier rebuild's shape is never shown.
 */
const CadReadModelRpc = Rpc.make(CAD_WS_METHODS.readModel, {
  payload: CadReadModelInput,
  success: CadModelFile,
  error: localError,
});

/** Ready-to-draw models. Served by `apps/server/src/cad/models`. */
export const CadModelRpcGroup = RpcGroup.make(CadReadModelRpc);

/**
 * Opens an assembly to look at, instead of the one the thread had. Its open part stays as it is. Returns
 * once the pieces are known. Their shapes follow, and `subscribeAssembly` tells of each. Fails with
 * `not-an-assembly` for a link to anything else.
 */
const CadOpenAssemblyRpc = Rpc.make(CAD_WS_METHODS.openAssembly, {
  payload: CadOpenAssemblyInput,
  error,
});

/** Reads the assembly as it is in the workspace now, and every shape that is not here yet. */
const CadSyncAssemblyRpc = Rpc.make(CAD_WS_METHODS.syncAssembly, {
  payload: CadThreadInput,
  error,
});

const CadCancelAssemblyInput = Schema.Union([
  Schema.Struct({ ...CadThreadInput.fields, revision: CadAssemblyStatus.fields.revision }),
  Schema.Struct({ ...CadThreadInput.fields, openingId: Schema.NonEmptyString }),
]);
export type CadCancelAssemblyInput = typeof CadCancelAssemblyInput.Type;

/** Closes only this opening, and only while there is nothing to show. Never contacts Onshape. */
const CadCancelAssemblyRpc = Rpc.make(CAD_WS_METHODS.cancelAssembly, {
  payload: CadCancelAssemblyInput,
  error: localError,
});

/** The pieces, which only change with `CadAssemblyStatus.revision`. Hundreds of kilobytes for a robot. */
const CadReadAssemblyRpc = Rpc.make(CAD_WS_METHODS.readAssembly, {
  payload: CadThreadInput,
  success: Schema.Struct({ revision: NonNegativeInt, assembly: CadAssembly }),
  error: localError,
});

/** The small tab picture while opening, if Onshape has one. Never sent with progress updates. */
const CadReadAssemblyThumbnailRpc = Rpc.make(CAD_WS_METHODS.readAssemblyThumbnail, {
  payload: Schema.Struct({ ...CadThreadInput.fields, revision: NonNegativeInt }),
  success: Schema.NullOr(Schema.String.check(Schema.isPattern(/^data:image\/(png|jpeg);base64,/))),
  error: localError,
});

/** `CadAssemblyStatus.robot`, to draw, or `no-model`. Its parts are named by the ids of the pieces. */
const CadReadAssemblyModelRpc = Rpc.make(CAD_WS_METHODS.readAssemblyModel, {
  payload: Schema.Struct({
    ...CadThreadInput.fields,
    /** Only the draft drawing this thread has, never the synced file in its place. */
    draftModelId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: CadAssemblyModelFile,
  error: localError,
});

/** Sends the current state first, null without an assembly, then every change. */
const CadSubscribeAssemblyRpc = Rpc.make(CAD_WS_METHODS.subscribeAssembly, {
  payload: CadThreadInput,
  success: Schema.NullOr(CadAssemblyStatus),
  error: localError,
  stream: true,
});

/** Current proposal and check on the drawing the panel shows. Null without a matching study. */
const CadSubscribeDriveRpc = Rpc.make(CAD_WS_METHODS.subscribeDrive, {
  payload: Schema.Struct({ ...CadThreadInput.fields, drawing: CadDrive.Drawing }),
  success: Schema.NullOr(CadDrive.Panel),
  error: localError,
  stream: true,
});

/** Editing makes a new proposal. Acceptance always concerns the exact, complete proposal seen. */
const CadReviewDriveRpc = Rpc.make(CAD_WS_METHODS.reviewDrive, {
  payload: Schema.Struct({
    ...CadThreadInput.fields,
    revision: Schema.String,
    change: Schema.Union([
      Schema.Struct({ action: Schema.Literal("propose"), proposal: CadDrive.Proposal }),
      Schema.Struct({ action: Schema.Literal("accept") }),
    ]),
  }),
  error: Schema.Union([localError, CadDrive.DriveError]),
});

/** The list that the client saw. Fails with `places-changed` when it is another one by now. */
const SeenPlacing = {
  ...CadThreadInput.fields,
  on: CadPlacing.fields.on,
  revision: CadPlacing.fields.revision,
};
/** Places, moves and takes back parts on this computer only: all of the edits, or none. */
const CadUpdatePlacingRpc = Rpc.make(CAD_WS_METHODS.updatePlacing, {
  payload: Schema.Struct({
    ...SeenPlacing,
    /**
     * The robot as the client saw it. Needed to hold a part to one of it, because after a sync another part can
     * have that one's place.
     */
    robotAt: Schema.optionalKey(OnshapeMicroversionId),
    edits: Schema.Array(CadPlacingEdit),
  }),
  success: CadPlacing,
  error: localError,
});

/** One step for all who place parts there, whoever made it. */
const CadStepPlacingRpc = Rpc.make(CAD_WS_METHODS.stepPlacing, {
  payload: Schema.Struct({ ...SeenPlacing, step: Schema.Literals(["undo", "redo"]) }),
  success: CadPlacing,
  error: localError,
});

/**
 * Sends the current state first, null without an assembly, then every change. While someone is subscribed,
 * the placed parts are drawn with the assembly, also after an edit of the draft. Never contacts Onshape.
 */
const CadSubscribePlacingRpc = Rpc.make(CAD_WS_METHODS.subscribePlacing, {
  payload: CadThreadInput,
  success: Schema.NullOr(CadPlacing),
  error: localError,
  stream: true,
});

/**
 * Reads a part of another document at the version its link names, or else at the newest one. Only for a click of the user: no agent may
 * load what the user never chose. Without `partId`, the answer to a link with several parts is to choose.
 */
const CadLoadBoughtPartRpc = Rpc.make(CAD_WS_METHODS.loadBoughtPart, {
  payload: Schema.Struct({
    ...CadThreadInput.fields,
    url: Schema.String,
    partId: Schema.optionalKey(CadBoughtPart.fields.partId),
  }),
  success: CadBoughtAnswer,
  error,
});

/** Takes it off the list. Copies that are placed stay. */
const CadForgetBoughtPartRpc = Rpc.make(CAD_WS_METHODS.forgetBoughtPart, {
  payload: Schema.Struct({
    ...CadThreadInput.fields,
    source: CadBoughtPart.fields.source,
    partId: CadBoughtPart.fields.partId,
  }),
  error: localError,
});

/** Sends the current list first, then every change. The newest is last. */
const CadSubscribeBoughtPartsRpc = Rpc.make(CAD_WS_METHODS.subscribeBoughtParts, {
  payload: CadThreadInput,
  success: Schema.Array(CadBoughtPart),
  error: localError,
  stream: true,
});

/** An assembly to look at, and the parts placed on it here. Served by `apps/server/src/cad/assembly`. */
export const CadAssemblyRpcGroup = RpcGroup.make(
  CadOpenAssemblyRpc,
  CadSyncAssemblyRpc,
  CadCancelAssemblyRpc,
  CadReadAssemblyRpc,
  CadReadAssemblyThumbnailRpc,
  CadReadAssemblyModelRpc,
  CadSubscribeAssemblyRpc,
  CadSubscribeDriveRpc,
  CadReviewDriveRpc,
  CadUpdatePlacingRpc,
  CadStepPlacingRpc,
  CadSubscribePlacingRpc,
  CadLoadBoughtPartRpc,
  CadForgetBoughtPartRpc,
  CadSubscribeBoughtPartsRpc,
);

/**
 * Sends the current state first, then every change. While someone is subscribed, each edit to the
 * draft is rebuilt on this computer. The panel can also request a temporary Onshape preview when
 * the local result leaves changes out. Stays open without a local copy, or
 * with one that cannot be read.
 */
const CadSubscribeLocalRebuildRpc = Rpc.make(CAD_WS_METHODS.subscribeLocalRebuild, {
  payload: Schema.Struct({ ...CadThreadInput.fields, preview: Schema.optionalKey(Schema.Boolean) }),
  success: CadLocalRebuild,
  error: localError,
  stream: true,
});

/**
 * Rebuilds a milestone on this computer, as `readMilestone` gives it, and answers when that is done:
 * seconds, or minutes for a large part. Its shape is there until a milestone of the thread is rebuilt
 * again, which can be this one with another outcome. There is none for one that cannot be gone back
 * to, because nothing is left to compare it with. Ending the call ends the rebuild.
 */
const CadRebuildMilestoneRpc = Rpc.make(CAD_WS_METHODS.rebuildMilestone, {
  payload: CadReadMilestoneInput,
  success: CadLocalResult,
  error: localError,
});

/** What this computer rebuilds. Served by `apps/server/src/cad/local`. */
export const CadLocalRpcGroup = RpcGroup.make(CadSubscribeLocalRebuildRpc, CadRebuildMilestoneRpc);
