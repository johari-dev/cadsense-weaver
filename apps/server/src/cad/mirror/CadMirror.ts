import {
  type CadDraft,
  type CadDraftAuthor,
  type CadDraftVersion,
  type CadDraftVersionSummary,
  type CadError,
  type CadImportInput,
  type CadLocalCopyStatus,
  type CadLocalError,
  type CadLocalResult,
  type CadManifest,
  type CadPartLook,
  type CadMilestone,
  type CadMilestoneDraft,
  CadMilestoneId,
  type CadPartStudioRef,
  type CadRequestState,
  type CadReadDraftVersionInput,
  type CadReadMilestoneInput,
  CadRequestError,
  type CadRestoreMilestoneInput,
  type CadSaveMilestoneInput,
  type CadSetTargetInput,
  type CadStartPartInput,
  type CadSyncInput,
  CadTargetNotEmptyError,
  type CadThreadInput,
  type CadUpdateDraftInput,
  type CadUpdateDraftResult,
  type OnshapeElementId,
  type OnshapeMicroversionId,
  type OnshapeUserId,
  type MessageId,
  type ThreadId,
  OnshapeApiVersion,
} from "@t3tools/contracts";
import { changeableStudioOf, studioInDocument } from "@t3tools/shared/cadVariables";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as BigDecimal from "effect/BigDecimal";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  joinReferences,
  lacksIds,
  type References,
  referencesWithoutIds,
} from "../batch/featureDiff.ts";
import { isAsAnswered, sameFeatureJson } from "../batch/sameFeatureJson.ts";
import { findValueConflicts, withValues } from "../batch/tables.ts";
import * as CadModels from "../models/CadModels.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { GeometryCalls, geometryCalls } from "../readGeometry.ts";
import { readUses, standsAlone, usersOf } from "../variableUsers.ts";
import {
  applyOperations,
  contentIdOf,
  diffFeatures,
  regainIds,
  sameJson,
  withIdsFrom,
  wordlessReferences,
  workingListProblem,
} from "./featureList.ts";
import * as CadRequests from "./CadRequests.ts";
import * as LocalCopies from "./LocalCopies.ts";
import * as Milestones from "./Milestones.ts";
import * as PartStudioReads from "./PartStudioReads.ts";
import { afterSend, matchesSend, originalsOf, type Sent, sentForTab } from "./afterSend.ts";
import { type AlreadyAdded, rebaseExternal } from "./rebaseExternal.ts";
import { hasSameTables, variableChangesOn } from "./variableChanges.ts";

/** Of the states from before each message, for one thread. Packed, a large part's is about 0.2 MB. */
const REQUEST_LIMIT = { files: 200, bytes: 100 * 1024 ** 2 };

type StoredSummary = Milestones.StoredMilestone["milestone"];

/** What a kept draft is made from. */
type Kept = Pick<
  LocalCopies.OpenCopy,
  | "revision"
  | "manifest"
  | "baseFeatures"
  | "workingFeatures"
  | "variableStudios"
  | "variableChanges"
  | "partLooks"
  | "history"
  | "requests"
  | "document"
>;

/** A document can have many tabs, and a sync does not wait for all of them. */
const TABLE_USERS_TIMEOUT = "8 seconds";

/**
 * For an import that nobody asked for by itself. Both hold when the copy is replaced. It ends once the features are
 * here, because a send waits for it that only needs those. The shape follows, and who else uses a Variable Studio is not asked.
 */
export interface OnlyInPlaceOf {
  /** An edit of a named assembly part may only activate the version the agent inspected. */
  readonly expectedMicroversionId?: OnshapeMicroversionId | undefined;
  /** Picking a part in the assembly, as opposed to the import for a send. */
  readonly picked?: true;
  /**
   * The revision of the copy that may go, or null when there must be none. Else `draft-changed`, also with
   * edits to its files that are not in the draft, which have no revision.
   */
  readonly revision: number | null;
  /** Runs the replacement, and keeps what it is for as it is until then. Or fails, and nothing is replaced. */
  readonly during: <A, E>(replace: Effect.Effect<A, E>) => Effect.Effect<A, E | CadLocalError>;
}

/** Inputs for a speculative rebuild only. Opening still verifies the workspace and reads the shape. */
export interface PickInputs {
  readonly accountId: OnshapeUserId;
  readonly savedModelId?: string;
  readonly source: CadPartStudioRef;
  readonly features: CadDraft["baseFeatures"];
  readonly featureStatuses: CadManifest["featureStatuses"];
  readonly variableTables: CadDraft["variableTables"];
  readonly text: Uint8Array | null;
}

type PreparePart = (inputs: PickInputs) => Effect.Effect<void>;

export interface CommittedEdit {
  readonly draft: CadDraft;
  readonly sizes: boolean;
}

export interface CommittedSizes {
  readonly draft: CadDraft;
  /** Captured under the copy lock, even when this save joins an earlier undo step. */
  readonly before: Pick<CadDraft, "workingFeatures" | "variableChanges">;
}

interface SentSizes {
  /** Only size edits without placements can use a previous drawing. */
  readonly drawingTarget?: CadPartStudioRef;
  /** A later draft moved intact. Only its immediate successor may use this handoff. */
  readonly carried: boolean;
  readonly before: number | null;
  readonly after: number;
  readonly base: CadPartStudioRef;
  readonly originals: CadDraft["variableChanges"];
}

export const STATUS_DEBOUNCE = "50 millis";

/** Each thread's local copy of a Part Studio and the draft edited in it. */
export class CadMirror extends Context.Service<
  CadMirror,
  {
    /** Prepared tabs that reference every requested table. Hints only until the guarded pick verifies main. */
    readonly preparedUsers: (
      source: CadPartStudioRef,
      accountId: OnshapeUserId,
      tables: ReadonlySet<OnshapeElementId>,
    ) => Effect.Effect<ReadonlySet<OnshapeElementId>>;
    /** A reader bound to the opening account. Null when there is no allowance to spare. */
    readonly preparePicks: (
      savedFor?: OnshapeUserId,
    ) => Effect.Effect<
      (source: CadPartStudioRef) => Effect.Effect<PickInputs | null, CadError>,
      CadError
    >;
    /** Answers with the revision of the new copy. */
    readonly importPartStudio: (
      input: CadImportInput,
      only?: OnlyInPlaceOf,
      prepare?: PreparePart,
    ) => Effect.Effect<number, CadError>;
    /**
     * Replaces the thread's copy with an empty part that Onshape does not know, on the same terms as
     * an import. Answers with its revision. An agent replaces nothing: it is refused in a thread that has a part, whatever its
     * state. Never contacts Onshape.
     */
    readonly startPart: (
      input: CadStartPartInput,
      author: CadDraftAuthor,
    ) => Effect.Effect<CadUpdateDraftResult, CadLocalError>;
    /**
     * Makes an empty Part Studio the place a part goes to that was never merged. Only
     * `CadBatches.setTarget` may call it, because it knows whether a batch still needs the old place.
     */
    readonly setTarget: (input: CadSetTargetInput) => Effect.Effect<CadUpdateDraftResult, CadError>;
    /**
     * Fails with `not-in-onshape` for a part started here. With `expectedMicroversionId`, fails with
     * `main-keeps-changing` and changes nothing unless main is still there. For a caller that checked main before giving up the draft.
     */
    readonly sync: (
      input: CadSyncInput & {
        /** Only after verifying this send at expectedMicroversionId. */
        readonly sent?: Sent;
        readonly alreadyAdded?: AlreadyAdded;
        readonly expectedMicroversionId?: OnshapeMicroversionId;
        /**
         * Nobody asked for it, so it fails with `draft-has-edits` for anything in the draft or its history that
         * was not sent, also where a sync could keep that. Does nothing when another Part Studio is open by now.
         */
        readonly leavesWork?: PartStudioReads.PartStudio;
      },
    ) => Effect.Effect<void, CadError>;
    /**
     * Says that Onshape has merged this revision of the thread's draft into `source`, before anybody has read
     * main back. The messages for a part that was started here then stay with it. Changes nothing else, and
     * nothing at all for another part than the one that is open.
     */
    readonly noteMerge: (input: {
      readonly threadId: ThreadId;
      readonly draftRevision: number;
      readonly source: CadPartStudioRef;
    }) => Effect.Effect<void>;
    /** Finds out the version of the tab for a copy from before that was kept. One read, and only once. */
    readonly learnTabVersion: (input: CadThreadInput) => Effect.Effect<void, CadError>;
    /** A verified Send can be interrupted after saving the copy but before saving its shape. */
    readonly resumeShape: (
      input: CadThreadInput &
        Pick<CadManifest, "source" | "accountId"> & {
          /** Robot Sync retries only an unfinished reference on the same copy. */
          readonly onlyPending?: boolean;
        },
    ) => Effect.Effect<Fiber.Fiber<void> | null, CadLocalError>;
    /** Whether the thread has a part. Waits for no edit, and opens nothing. */
    readonly hasPart: (input: CadThreadInput) => Effect.Effect<boolean>;
    /** Whether it has one that is read in a moment. The same holds for this. */
    readonly hasSmallPart: (input: CadThreadInput) => Effect.Effect<boolean>;
    /** The selected tab first, then the others at the same chat revision, under one lock. */
    readonly readDocument: (
      input: CadThreadInput,
    ) => Effect.Effect<ReadonlyArray<CadDraft>, CadLocalError>;
    /** The previous revision, only when Send made its visible sizes the current base. */
    readonly sizesBeforeSend: (threadId: ThreadId, revision: number) => SentSizes | undefined;
    /** Internal only. A panel can start drawing as soon as the draft and its undo version are saved. */
    readonly committedEdits: (input: CadThreadInput) => Stream.Stream<CommittedEdit>;
    readonly committedSizes: (input: CadThreadInput) => Stream.Stream<CommittedSizes>;
    /** Fast confirmation of a saved snapshot. Otherwise reopen the copy normally. */
    readonly isCurrentSize: (threadId: ThreadId, draft: CadDraft) => Effect.Effect<boolean>;
    readonly readDraft: (
      input: CadThreadInput & { readonly withRestore?: true },
    ) => Effect.Effect<CadDraft & { readonly restore?: number }, CadLocalError>;
    /**
     * With `joinsLast`, it belongs to the edit that made `revision`, and one undo takes back both. That one
     * has to be the caller's own.
     */
    readonly updateDraft: (
      input: CadUpdateDraftInput,
      author: CadDraftAuthor,
      about?: Pick<LocalCopies.About, "joinsLast" | "restoreAnswer">,
    ) => Effect.Effect<CadUpdateDraftResult & { readonly restore?: number }, CadLocalError>;
    /**
     * Runs an agent's edit that is saved in more than one step, and lets `settled` know of it from the first
     * moment. It keeps nobody from editing meanwhile: the revision tells one edit from another.
     */
    readonly inSteps: <A, E, R>(
      threadId: ThreadId,
      edit: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Waits until no agent's edit runs any more. One often asks for the result in the same moment. */
    readonly settled: (input: CadThreadInput) => Effect.Effect<void>;
    /** A drawing may still belong to an older edit while its part and variable tables are unchanged. */
    readonly isDrawingCurrent: (
      threadId: ThreadId,
      draft: CadDraft,
    ) => Effect.Effect<boolean, CadLocalError>;
    readonly readHistory: (
      input: CadThreadInput,
    ) => Effect.Effect<ReadonlyArray<CadDraftVersionSummary>, CadLocalError>;
    readonly readDraftVersion: (
      input: CadReadDraftVersionInput,
    ) => Effect.Effect<CadDraftVersion, CadLocalError>;
    readonly status: (input: CadThreadInput) => Stream.Stream<CadLocalCopyStatus, CadLocalError>;
    readonly saveMilestone: (
      input: CadSaveMilestoneInput,
      author: CadDraftAuthor,
    ) => Effect.Effect<CadMilestone, CadLocalError>;
    readonly readMilestone: (
      input: CadReadMilestoneInput,
    ) => Effect.Effect<CadMilestoneDraft, CadLocalError>;
    /**
     * The same as a draft, with the milestone's own revision. Fails when the copy cannot be read, where
     * `readMilestone` still gives the milestone as it was kept.
     */
    readonly milestoneDraft: (
      input: CadReadMilestoneInput,
    ) => Effect.Effect<{ readonly draft: CadDraft; readonly canRestore: boolean }, CadLocalError>;
    /**
     * Runs `save` with something made of this milestone, and lets no sync or import in until it has ended.
     * Null when the milestone is of an older base by now, and nothing is saved. `save` must not ask for the
     * thread's draft, which waits for it.
     */
    readonly whileRestorable: <A, E, R>(
      input: CadReadMilestoneInput,
      save: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | null, E | CadLocalError, R>;
    /** For the user alone. Keeps the present as a milestone first. */
    readonly restoreMilestone: (
      input: CadRestoreMilestoneInput,
    ) => Effect.Effect<CadUpdateDraftResult, CadLocalError>;
    readonly milestones: (
      input: CadThreadInput,
    ) => Stream.Stream<ReadonlyArray<CadMilestone>, CadLocalError>;
    readonly requests: (
      input: CadThreadInput,
    ) => Stream.Stream<ReadonlyArray<CadRequestState>, CadLocalError>;
    /**
     * Where the user went back to, as long as nobody has edited the draft since: to before a message, or
     * to a milestone. Null otherwise. For telling the agent, so it never fails.
     */
    readonly wentBackTo: (input: CadThreadInput) => Effect.Effect<
      | ((
          | { readonly _tag: "message"; readonly text: string | null }
          | { readonly _tag: "milestone"; readonly milestone: StoredSummary }
        ) & {
          /** The milestone that holds what the draft was until then. */
          readonly present: StoredSummary;
          /** The draft that this made. Of any other one it says nothing. */
          readonly revision: number;
        })
      | null
    >;
    /**
     * A file with the text of what the base's sketches refer to, for rebuilding it on this computer.
     * Null when there is none, or none is needed. Its text must never go into a feature. Waits for it
     * a while when an import or sync has only just finished.
     */
    readonly sketchText: (
      input: CadThreadInput & {
        readonly source?: CadManifest["source"];
        readonly selected?: CadManifest["source"];
      },
    ) => Effect.Effect<string | null>;
  }
>()("t3/cad/mirror/CadMirror") {}

/** Its rebuild waits for this. Recorded answers took a quarter of a second. */
const TEXT_TIMEOUT = "10 seconds";

const refuse = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });

/** Agreeing to lose a draft covers the revision the user saw, and nothing newer. */
const requireRevision = (copy: LocalCopies.OpenCopy, revision: number | undefined) =>
  revision === undefined || revision === copy.revision
    ? Effect.void
    : Effect.fail(refuse("draft-changed"));

const requireMain = (main: OnshapeMicroversionId, expected: OnshapeMicroversionId | undefined) =>
  expected === undefined || expected === main
    ? Effect.void
    : Effect.fail(refuse("main-keeps-changing"));

/** For the manifest, which has the field only when there is something in it. */
const noted = (unseenReferences: References) =>
  Object.keys(unseenReferences).length === 0 ? {} : { unseenReferences };

// Status and draft readers share the same immutable feature lists on an unchanged copy.
const diffs = new WeakMap<
  CadDraft["workingFeatures"],
  Pick<CadDraft, "baseFeatures" | "operations">
>();
const operationsOf = ({
  baseFeatures,
  workingFeatures,
}: Pick<CadDraft, "baseFeatures" | "workingFeatures">) => {
  const known = diffs.get(workingFeatures);
  if (known?.baseFeatures === baseFeatures) return known.operations;
  const operations = diffFeatures(baseFeatures, workingFeatures);
  diffs.set(workingFeatures, { baseFeatures, operations });
  return operations;
};

const looksOf = ({ partLooks = [] }: Pick<CadDraft, "partLooks">) => partLooks;
/** The last for each body counts. Without its feature there is no body, and undo brings both back. */
const looksOn = (features: CadDraft["workingFeatures"], looks: ReadonlyArray<CadPartLook>) => {
  const known = new Set(features.map(({ featureId }) => featureId));
  const byBody = new Map(looks.map((look) => [`${look.nth} ${look.madeBy}`, look]));
  return [...byBody.values()].flatMap(({ madeBy, nth, name, color, given }): Array<CadPartLook> => {
    if (!known.has(madeBy) || (name === undefined && color === undefined)) return [];
    // Always in the order in which it is read back, or the same look would be another version of the draft.
    const what = { ...(name !== undefined && { name }), ...(color && { color }) };
    const { count, min, max } = given;
    return [{ madeBy, nth, ...what, given: { count, min, max } }];
  });
};

/** Edits the draft had to refuse count too: replacing the working file takes it away from whoever is fixing it. */
const hasEdits = (copy: LocalCopies.OpenCopy) =>
  copy.hasRefusedEdits ||
  copy.document?.others.some(
    (tab) =>
      operationsOf(tab).length > 0 || tab.variableChanges.length > 0 || looksOf(tab).length > 0,
  ) === true ||
  operationsOf(copy).length > 0 ||
  copy.variableChanges.length > 0 ||
  looksOf(copy).length > 0;

/** How many differ between the two lists, each counted once by what it is about. */
const countChanged = <A>(
  one: ReadonlyArray<A>,
  next: ReadonlyArray<A>,
  aboutOf: (each: A) => string,
) => {
  const isIn = (list: ReadonlyArray<A>, wanted: A) => list.some((each) => sameJson(each, wanted));
  const changed = [
    ...one.filter((each) => !isIn(next, each)),
    ...next.filter((each) => !isIn(one, each)),
  ];
  return new Set(changed.map(aboutOf)).size;
};

type Content = Pick<Kept, "baseFeatures" | "workingFeatures" | "variableChanges" | "partLooks">;
const contentOf = (one: Content) =>
  contentIdOf(one.baseFeatures, one.workingFeatures, one.variableChanges, looksOf(one));
/** How many things differ in `next`. Null when a sync brought changes of its own between the two. */
const changesSince = (one: Content, next: Content) =>
  sameFeatureJson(one.baseFeatures, next.baseFeatures)
    ? diffFeatures(one.workingFeatures, next.workingFeatures).length +
        countChanged(
          one.variableChanges,
          next.variableChanges,
          ({ elementId, name }) => `${elementId} ${name}`,
        ) +
        countChanged(looksOf(one), looksOf(next), ({ madeBy, nth }) => `${nth} ${madeBy}`) ||
      // Only the order of new features is another, which can still build another shape.
      Number(contentOf(one) !== contentOf(next))
    : null;

/** Edits, or versions with another content that undo or redo still leads to. */
const holdsWork = (copy: LocalCopies.OpenCopy) =>
  hasEdits(copy) ||
  Boolean(copy.document?.undo.length || copy.document?.redo.length) ||
  copy.history.some(({ contentId }) => contentId !== copy.history[0]?.contentId);

/**
 * Whether the draft, or a version that undo or redo leads to, has a value for one of the tables. Then they
 * are part of what the draft was made from: on other tables, it could replace somebody else's value unseen.
 */
const changesVariables = (copy: LocalCopies.StoredTab) =>
  copy.history.some((version) => version.changesVariables);

/** The Part Studio and Variable Studio can spell the same result differently. */
const sameFinishedValue = (own: string, listed: string | null) => {
  if (own === listed) return true;
  if (listed === null) return false;
  const scalar = /^(\S+)(?: (meter|radian|degree))?$/;
  const left = scalar.exec(own);
  const right = scalar.exec(listed);
  if (!left || !right || left[2] !== right[2]) return false;
  const a = BigDecimal.fromString(left[1]!);
  const b = BigDecimal.fromString(right[1]!);
  return Option.isSome(a) && Option.isSome(b) && BigDecimal.equals(a.value, b.value);
};

const isOf = (
  copy: LocalCopies.OpenCopy | null,
  studio: PartStudioReads.PartStudio,
): copy is LocalCopies.OpenCopy => {
  const { microversionId: _version, ...source } = copy?.manifest?.source ?? {};
  return sameJson(source, studio);
};

/** The oldest version that is kept is always the one that the history began with. */
const historySinceOf = ({ history, revision }: LocalCopies.StoredTab) =>
  history.at(-1)?.revision ?? revision;

/** The verified merge permits moving later edits only within the draft that was sent. */
const canMoveEdits = (copy: LocalCopies.OpenCopy, sent: Sent) =>
  !copy.document &&
  !sent.plan.otherParts?.length &&
  copy.revision > sent.plan.draftRevision &&
  copy.problem === null &&
  !copy.hasRefusedEdits &&
  copy.manifest?.accountId === sent.accountId &&
  copy.manifest.apiVersion === sent.apiVersion &&
  sameJson(copy.manifest.source, sent.plan.source) &&
  (copy.placementSince ?? historySinceOf(copy)) === sent.historySince;

/** A shared row is presented in each tab that uses it and counted only on its first occurrence. */
const otherParts = (copy: Pick<LocalCopies.OpenCopy, "document" | "variableStudios">) => {
  const tables = new Set(copy.variableStudios.map(({ elementId }) => elementId));
  return (copy.document?.others ?? []).flatMap((tab) => {
    if (!tab.manifest) return [];
    const count =
      operationsOf(tab).length +
      looksOf(tab).length +
      tab.variableChanges.filter(({ elementId }) => !tables.has(elementId)).length;
    for (const { elementId } of tab.variableStudios) tables.add(elementId);
    const { source, name } = tab.manifest;
    return count ? [{ source, name, count }] : [];
  });
};

const draftOf = (copy: LocalCopies.StoredTab & Partial<LocalCopies.OpenCopy>): CadDraft => ({
  ...(copy.document && {
    otherParts: otherParts(copy),
    documentHistory: {
      undo: copy.document.undo.length > 0,
      redo: copy.document.redo.length > 0,
      undoPart:
        !copy.document.undoPartBlocked &&
        copy.document.undo.some(({ elementId }) => elementId === copy.manifest?.source.elementId),
    },
  }),
  manifest: copy.manifest,
  baseFeatures: copy.baseFeatures,
  workingFeatures: copy.workingFeatures,
  variableTables: copy.variableTables,
  variableStudios: copy.variableStudios,
  variableChanges: copy.variableChanges,
  ...(looksOf(copy).length > 0 && { partLooks: looksOf(copy) }),
  revision: copy.revision,
  historySince: historySinceOf(copy),
  ...(copy.placementSince !== undefined && { placementSince: copy.placementSince }),
  operations: operationsOf(copy),
  workingFilesProblem: copy.problem ?? null,
});

/** Reading and comparing a stored copy of this size takes some hundredths of a second, all in one go. */
const MAX_SMALL_BYTES = 1_000_000;

const make = Effect.gen(function* () {
  const bridge = yield* OnshapeBridge.OnshapeBridge;
  const sharedGeometry = yield* GeometryCalls;
  const geometry = (reads: PartStudioReads.Reads, microversionId: OnshapeMicroversionId) =>
    Effect.scoped(
      Effect.flatMap(sharedGeometry, (from) =>
        reads.geometry(microversionId, undefined, false, from),
      ),
    );
  const models = yield* CadModels.CadModels;
  const fs = yield* FileSystem.FileSystem;
  const asked = yield* CadRequests.CadRequests;
  const copies: LocalCopies.LocalCopies = yield* LocalCopies.make({
    beforeFilesEdit: (threadId, copy, next, savedAt) =>
      Effect.flatMap(asked.at(threadId, savedAt), (messageId) =>
        noteRequest(threadId, copy, next, messageId),
      ),
    afterFilesEdit: (threadId) => announce(threadId),
  });
  const kept = yield* Milestones.make;
  const random = yield* SecureRandom.SecureRandom;
  /** Held while a copy is opened and saved, never while Onshape is read. */
  const copyLock = yield* KeyedLock.make<ThreadId>();
  // A field edit can be waiting for the copy lock while Send makes its visible
  // values the new base. Keep the old defaults until the pending edit arrives.
  const sentSizes = new Map<ThreadId, SentSizes>();
  const sizesBeforeSend = (threadId: ThreadId, revision: number) => {
    const sent = sentSizes.get(threadId);
    return sent?.after === revision ? sent : undefined;
  };
  /** Held for a whole import or sync, so an older read of main cannot land after a newer one. */
  const syncLock = yield* KeyedLock.make<ThreadId>();
  /** The edits of agents that have not ended yet. */
  const running = new Map<ThreadId, ReadonlyArray<Deferred.Deferred<void>>>();
  /** While one runs, what was saved last, and the message it was for. A step that joins it is for the same one. */
  const lastByAgent = new Map<
    ThreadId,
    { readonly revision: number; readonly messageId: MessageId | null }
  >();
  const changes = yield* PubSub.unbounded<ThreadId>();
  const edits = yield* PubSub.unbounded<{
    threadId: ThreadId;
    saved: CommittedEdit & CommittedSizes;
  }>();
  const committedEdits = ({ threadId }: CadThreadInput) =>
    Stream.fromPubSub(edits).pipe(
      Stream.filter((edit) => edit.threadId === threadId),
      Stream.map(({ saved }) => saved),
    );
  const committedSizes = (input: CadThreadInput) =>
    committedEdits(input).pipe(Stream.filter((edit) => edit.sizes));
  const syncing = new Map<ThreadId, { copy: number; shape: number }>();
  const scope = yield* Effect.scope;
  const readingText = new Map<ThreadId, Fiber.Fiber<void>>();
  /** The shape that still follows a copy opened for a send. */
  const readingShape = new Map<ThreadId, Fiber.Fiber<void>>();

  const announce = (threadId: ThreadId) => PubSub.publish(changes, threadId);
  // A shape can also go to make room, for a milestone or for another thread's.
  yield* Stream.runForEach(models.keptChanges, announce).pipe(
    Effect.forkIn(scope, { startImmediately: true }),
  );

  const open = (threadId: ThreadId) =>
    copies
      .open(threadId)
      .pipe(Effect.catchTags({ DamagedCopyError: () => Effect.fail(refuse("storage-failed")) }));

  const openExisting = Effect.fnUntraced(function* (threadId: ThreadId) {
    return (yield* open(threadId)) ?? (yield* refuse("no-local-copy"));
  });

  /** A copy that came from Onshape, and so can be synced. */
  const openSynced = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { manifest, ...copy } = yield* openExisting(threadId);
    return manifest === null ? yield* refuse("not-in-onshape") : { ...copy, manifest };
  });

  const countSync = (threadId: ThreadId, kind: "copy" | "shape", change: 1 | -1) =>
    Effect.suspend(() => {
      const pending = syncing.get(threadId) ?? { copy: 0, shape: 0 };
      pending[kind] += change;
      if (pending.copy === 0 && pending.shape === 0) syncing.delete(threadId);
      else syncing.set(threadId, pending);
      return announce(threadId);
    });
  const whileSyncing = <A, E>(threadId: ThreadId, sync: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      countSync(threadId, "copy", 1),
      () => syncLock.withLock(threadId, sync),
      () => countSync(threadId, "copy", -1),
    );

  /** Another copy is here, so nobody needs that shape any more. Goes on at once: it can wait for what the caller holds. */
  const leaveShape = (threadId: ThreadId) =>
    Effect.sync(() => {
      readingShape.get(threadId)?.interruptUnsafe();
      readingShape.delete(threadId);
    });

  /** Reads the shape for a copy that was just saved without it, unless a sync is quicker. */
  const readShapeLater = Effect.fn("CadMirror.readShapeLater")(function* (
    threadId: ThreadId,
    reads: ReturnType<typeof PartStudioReads.make>,
    source: CadManifest["source"],
    features: LocalCopies.OpenCopy["baseFeatures"],
    merged?: Sent["merged"],
  ) {
    const { elementId, microversionId } = source;
    const base = { elementId, microversionId };
    yield* countSync(threadId, "shape", 1);
    const pending = merged?.takeModel?.();
    const reading = yield* Effect.gen(function* () {
      if (pending && merged) {
        const modelId = yield* pending.ready;
        const done = yield* Effect.gen(function* () {
          if (!sameJson((yield* open(threadId))?.manifest?.source, source)) return true;
          if ((yield* models.shapesOf(threadId, base)).synced === "same") return true;
          if (!modelId) return false;
          const from = { batchId: merged.batchId, modelId };
          if (!(yield* models.adoptSynced({ threadId, base, from }))) return false;
          yield* readMakersLater(threadId, reads, source, features);
          return true;
        }).pipe((adopt) => copyLock.withLock(threadId, adopt));
        if (done) return;
      }
      const { shape, partsWithoutShape } = yield* geometry(reads, microversionId);
      const makers = shape === null ? null : yield* reads.faceMakers(microversionId, features);
      yield* Effect.gen(function* () {
        const copy = yield* open(threadId);
        if (!sameJson(copy?.manifest?.source, source)) return;
        if ((yield* models.shapesOf(threadId, base)).synced === "same") return;
        const isDrawn =
          shape !== null &&
          (yield* models.save({
            threadId,
            source: { _tag: "synced", base },
            microversionId,
            ...shape,
            ...(makers ?? { faceFeatureIds: new Map() }),
            isSamePart: true,
          })) !== null;
        if (shape === null)
          yield* models.dropSynced({ threadId, base, partsWithoutShape, isSamePart: true });
        // Without any parts there are no faces to ask about.
        const isEmpty = shape === null && partsWithoutShape === 0;
        if (isEmpty || (isDrawn && makers !== null))
          yield* copies.touch(threadId, { faceMakersKnown: true });
        if (isDrawn && makers && PartStudioReads.separateBodies(features))
          yield* readBodiesLater(threadId, source, reads.accountId);
      }).pipe((save) => copyLock.withLock(threadId, save));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read the shape of a CAD part opened for a send.", { cause }),
      ),
      Effect.interruptible,
      Effect.ensuring(pending?.release ?? Effect.void),
      Effect.ensuring(countSync(threadId, "shape", -1)),
      Effect.forkIn(scope),
    );
    readingShape.set(threadId, reading);
    return reading;
  }, Effect.uninterruptible);

  const resumeShape: CadMirror["Service"]["resumeShape"] = Effect.fn("CadMirror.resumeShape")(
    function* ({ threadId, source, accountId, onlyPending }) {
      const shape = yield* models.shapesOf(threadId, source);
      if (shape.synced === "same" || (onlyPending && !shape.referencePending)) return null;
      const copy = yield* open(threadId);
      if (copy?.manifest?.accountId !== accountId || !sameJson(copy.manifest.source, source))
        return null;
      const current = readingShape.get(threadId);
      if (current && !current.pollUnsafe()) return current;
      const reads = PartStudioReads.make(bridge, source, accountId);
      return yield* readShapeLater(threadId, reads, source, copy.baseFeatures);
    },
    (read, { threadId }) => copyLock.withLock(threadId, read),
  );

  /** The checked mesh can use tolerance detail and lines drawn from faces. Keep
   * it intact and ask only for the ownership that a quick preview skips. */
  const readMakersLater = Effect.fn("CadMirror.readMakersLater")(function* (
    threadId: ThreadId,
    reads: PartStudioReads.Reads,
    source: CadManifest["source"],
    features: LocalCopies.OpenCopy["baseFeatures"],
  ) {
    const reading = yield* Effect.gen(function* () {
      const makers = yield* reads.faceMakers(source.microversionId, features);
      if (makers === null) return;
      yield* Effect.gen(function* () {
        if (!sameJson((yield* open(threadId))?.manifest?.source, source)) return;
        if (yield* models.noteFaceMakers({ threadId, base: source, ...makers })) {
          yield* copies.touch(threadId, { faceMakersKnown: true });
          yield* announce(threadId);
          if (PartStudioReads.separateBodies(features))
            yield* readBodiesLater(threadId, source, reads.accountId);
        }
      }).pipe((save) => copyLock.withLock(threadId, save));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not save the makers of the faces.", { cause }),
      ),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    readingShape.set(threadId, reading);
  }, Effect.uninterruptible);

  /**
   * Saves sketch references separately. A fresh link already started reading them alongside
   * the mesh. Other imports ask last. A missing answer never holds up the copy.
   */
  const readSketchText = Effect.fn("CadMirror.readSketchText")(function* (
    threadId: ThreadId,
    reads: ReturnType<typeof PartStudioReads.make>,
    source: CadManifest["source"],
    features: LocalCopies.OpenCopy["baseFeatures"],
    accountId: OnshapeUserId,
    unchangedFrom?: CadManifest["source"],
    savedText?: Uint8Array | null,
    started?: Effect.Effect<Uint8Array | null>,
  ) {
    const older = readingText.get(threadId);
    if (older !== undefined) yield* Fiber.interrupt(older);
    readingText.delete(threadId);
    if (wordlessReferences(features).size === 0) return;
    // The same version can be synced again, and its text is the same.
    const known = yield* Effect.orElseSucceed(copies.sketchTextPath(threadId, source), () => null);
    if (known !== null) return;
    const saved =
      unchangedFrom &&
      (yield* copies
        .sketchTextPath(threadId, unchangedFrom)
        .pipe(Effect.orElseSucceed(() => null)));
    const fetch = started ?? sketchFor(reads, new Pick({ ...source, accountId }));
    const text = savedText
      ? Effect.succeed(savedText)
      : saved
        ? fs.readFile(saved).pipe(Effect.catch(() => fetch))
        : fetch;
    const reading = yield* text.pipe(
      Effect.timeout(TEXT_TIMEOUT),
      Effect.flatMap((bytes) =>
        bytes === null ? Effect.void : copies.saveSketchText(threadId, source, bytes),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Onshape did not say what the sketches refer to.", { cause }),
      ),
      Effect.forkIn(scope),
    );
    readingText.set(threadId, reading);
  });

  const sketchFor = (reads: PartStudioReads.Reads, source: Pick) =>
    Cache.getOption(textAhead, source).pipe(
      Effect.orElseSucceed(Option.none),
      Effect.flatMap((cached) =>
        Option.isSome(cached)
          ? Effect.succeed(cached.value)
          : reads.sketchText(source.microversionId),
      ),
    );

  /** Nobody can know a damaged copy's revision, so agreeing to lose any revision allows replacing it. */
  const openToReplace = (threadId: ThreadId, discardRevision: number | undefined) =>
    discardRevision === undefined
      ? open(threadId)
      : copies
          .open(threadId)
          .pipe(Effect.catchTags({ DamagedCopyError: () => Effect.succeed(null) }));

  const signedInAccount = OnshapeBridge.signedInAccount(bridge);

  /** Who else a new value changes. Good to know, but the check before a merge asks again. */
  const findTableUsers = Effect.fn("CadMirror.findTableUsers")(
    function* (
      source: CadPartStudioRef,
      accountId: OnshapeUserId,
      tables: ReadonlyArray<OnshapeElementId>,
    ) {
      if (tables.length === 0) return () => ({});
      const { workspaceId, microversionId } = source;
      const { uses } = yield* readUses({
        bridge,
        source,
        accountId,
        workspaceId,
        microversionId,
        tables,
      });
      return (table: OnshapeElementId) => {
        const { users, unread } = usersOf(uses, [table]);
        return unread === null ? { usedBy: users.map(({ name }) => name) } : {};
      };
    },
    Effect.timeout(TABLE_USERS_TIMEOUT),
    Effect.catch((error) =>
      Effect.logWarning("Could not find out who uses a Variable Studio.", { error }).pipe(
        Effect.as(() => ({})),
      ),
    ),
  );

  // Live answers need two sightings of the same Main version. The assembly supplies the
  // first and variables checks again. Saved answers were already checked at import.
  class Pick extends Data.Class<CadPartStudioRef & { readonly accountId: OnshapeUserId }> {}
  const matchesPin = (manifest: CadManifest, source: CadPartStudioRef, accountId: OnshapeUserId) =>
    manifest.accountId === accountId &&
    manifest.apiVersion === OnshapeApiVersion.literal &&
    sameJson(manifest.source, source);

  // Only called for the verified readback of our own Send. Keep the old
  // file alive until the new shape's picks and geometry can be checked.
  function keepDrawing(
    sent: Sent,
    before: LocalCopies.StoredTab,
    source: CadPartStudioRef,
    features: CadDraft["baseFeatures"],
  ) {
    const prefixLength = before.baseFeatures.length;
    const tail = features.slice(prefixLength);
    if (
      !before.manifest?.isRolledToEnd ||
      !before.faceMakersKnown ||
      !sameJson(sent.plan.source, before.manifest.source) ||
      sent.plan.variableChanges?.length ||
      sent.plan.partLooks?.length ||
      sent.plan.operations.length !== tail.length ||
      sent.plan.operations.some((op) => op._tag !== "add-feature") ||
      !sameJson(sent.workingFeatures.slice(0, prefixLength), before.baseFeatures) ||
      !tail.length ||
      !isAsAnswered(before.baseFeatures, features.slice(0, prefixLength)) ||
      tail.some(
        (f) =>
          !["mirror", "deleteBodies", "transform"].includes(f.featureType) ||
          f.suppressed ||
          f.suppressionConfigured,
      )
    )
      return {};
    const { elementId, microversionId } = before.manifest.source;
    return {
      retain: {
        before: { elementId, microversionId },
        accountId: before.manifest.accountId,
        source,
        prefixLength,
      },
    };
  }

  // Older copies know who made the faces but not the bodies. If the first
  // matching chat still has the old file, another can already have the answer.
  const bodyAnswers = yield* Cache.makeWith(
    Effect.fnUntraced(
      function* ({ accountId, ...source }: Pick) {
        let features: LocalCopies.OpenCopy["baseFeatures"] | undefined;
        const seen = new Set<string>();
        for (const { syncedThreadId, modelId } of yield* models.syncedCopies(source)) {
          if (seen.has(modelId)) continue;
          const copy = yield* copies.stored(syncedThreadId).pipe(Effect.orElseSucceed(() => null));
          if (!copy?.manifest || !matchesPin(copy.manifest, source, accountId)) continue;
          const shape = yield* models.shapesOf(syncedThreadId, source);
          if (shape.shapeModelId !== modelId || !shape.onshapePath) continue;
          seen.add(modelId);
          features ??= copy.baseFeatures;
          const header = yield* readModelHeader(shape.onshapePath).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (header?.bodyQueries) return header.bodyQueries;
        }
        if (!features) return null;
        const reads = PartStudioReads.make(bridge, source, accountId);
        const makers = yield* reads.faceMakers(source.microversionId, features, true);
        return makers?.bodyQueries ?? null;
      },
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
    {
      capacity: 12,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value ? Duration.infinity : Duration.minutes(1),
    },
  );

  const readBodiesLater = Effect.fn("CadMirror.readBodiesLater")(function* (
    threadId: ThreadId,
    source: CadPartStudioRef,
    accountId: OnshapeUserId,
  ) {
    const reading = yield* Effect.gen(function* () {
      const shape = yield* models.shapesOf(threadId, source);
      if (!shape.onshapePath || !shape.shapeModelId) return;
      const header = yield* readModelHeader(shape.onshapePath);
      if (header.bodyQueries || !header.parts.length) return;
      const bodyQueries = yield* Cache.get(bodyAnswers, new Pick({ ...source, accountId }));
      if (!bodyQueries) return;
      yield* Effect.gen(function* () {
        const copy = yield* copies.stored(threadId);
        if (!copy?.manifest || !matchesPin(copy.manifest, source, accountId)) return;
        if ((yield* models.shapesOf(threadId, source)).shapeModelId !== shape.shapeModelId) return;
        if (
          yield* models.noteFaceMakers({
            threadId,
            base: source,
            faceFeatureIds: null,
            bodyQueries,
          })
        )
          yield* announce(threadId);
      }).pipe((save) => copyLock.withLock(threadId, save));
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.ignore({ log: true }),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    readingShape.set(threadId, reading);
  }, Effect.uninterruptible);

  const ahead = yield* Cache.makeWith(
    ({ accountId, ...source }: Pick) => PartStudioReads.make(bridge, source, accountId).readPick,
    {
      capacity: 12,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  // Both answers are pinned. A failed read or one missing pick ids must leave
  // the next selection free to ask again.
  const listsAhead = yield* Cache.makeWith(
    ({ accountId, ...source }: Pick) =>
      PartStudioReads.make(bridge, source, accountId).features(source.microversionId),
    {
      capacity: 3,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && !lacksIds(exit.value.features) ? Duration.infinity : Duration.zero,
    },
  );
  const textAhead = yield* Cache.makeWith(
    ({ accountId, ...source }: Pick) =>
      PartStudioReads.make(bridge, source, accountId).sketchText(source.microversionId),
    {
      capacity: 3,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Duration.infinity : Duration.zero,
    },
  );
  // Synced Part Studios are always the default configuration. A model record
  // alone knows neither the account nor the workspace that read the list.
  const savedPart = Effect.fn("CadMirror.savedPart")(function* (
    source: CadPartStudioRef,
    accountId: OnshapeUserId,
  ) {
    const candidates = yield* models.syncedCopies(source);
    let shape: { from: (typeof candidates)[number]; faceMakersKnown: boolean } | null = null;
    const missingText = [];
    for (const from of candidates) {
      const copy = yield* copies.stored(from.syncedThreadId).pipe(Effect.orElseSucceed(() => null));
      if (!copy?.manifest) continue;
      const { unseenReferences: _, ...manifest } = copy.manifest;
      if (!matchesPin(manifest, source, accountId)) continue;
      // The synced shape still belongs to this version even when an earlier
      // sync recovered a pick id or could not reach every Variable Studio.
      shape ??= { from, faceMakersKnown: copy.faceMakersKnown };
      if (!copy.tablesRead || manifest.idsMissing || lacksIds(copy.baseFeatures)) continue;
      // The first import has no older list to recover ids from. A later
      // sync can recover just one pick without setting idsMissing.
      if (copy.revision !== 1 && !copy.directList) continue;
      // Send can read the computed rows before the separate Variable Studio
      // verification finishes. Don't lend another chat a contradictory size.
      const consistent = copy.variableTables.every((table) => {
        const id = changeableStudioOf(table);
        const studio = copy.variableStudios.find(({ elementId }) => elementId === id);
        if (!studio) return true;
        return table.variables.every((row) => {
          const own = studio.variables.find(({ name }) => name === row.name);
          return (
            own?.type === row.type &&
            own.expression.trim() === row.expression?.trim() &&
            sameFinishedValue(own.value, row.value)
          );
        });
      });
      if (!consistent) continue;
      const features = copy.baseFeatures;
      const needsText = wordlessReferences(features).size > 0;
      const file = needsText
        ? yield* copies
            .sketchTextPath(from.syncedThreadId, source)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      const text = file ? yield* fs.readFile(file).pipe(Effect.orElseSucceed(() => null)) : null;
      const pick = {
        from,
        manifest,
        features,
        variableTables: copy.variableTables,
        variableStudios: copy.variableStudios,
        tablesRead: copy.tablesRead,
        faceMakersKnown: copy.faceMakersKnown,
        text: text?.length ? text : null,
      };
      if (!needsText || pick.text) return { pick, shape: null, linkOnly: null };
      // Prefer a complete copy. Only links can fill in a missing sketch later.
      if (!missingText.length) missingText.push(pick);
    }
    return { pick: null, shape, linkOnly: missingText[0] };
  });

  const preparePicks = Effect.fn("CadMirror.preparePicks")(function* (savedFor?: OnshapeUserId) {
    const accountId = yield* signedInAccount;
    return Effect.fnUntraced(function* (source: CadPartStudioRef) {
      if (bridge.canReadAhead?.() === false) return null;
      if (savedFor !== undefined && savedFor !== accountId) return null;
      const key = new Pick({ ...source, accountId });
      const { pick: copy } = yield* savedPart(source, accountId);
      if (copy) {
        // An exact synced copy can identify a user of a shared size before
        // the engine is ready. The pick still checks Main before saving.
        const tables = copy.variableTables;
        const editable = new Set(copy.variableStudios.map((studio) => studio.elementId));
        const complete =
          editable.size > 0 &&
          tables.every((table) => {
            const id = changeableStudioOf(table);
            return id === null || editable.has(id);
          });
        const check = copies.tableCheck(source, accountId, tables);
        if (complete && (yield* check.matches)) {
          yield* Cache.set(ahead, key, { tables, unambiguous: true });
        } else if (savedFor === undefined) {
          // Older copies learn from the ordinary opening read. Startup stays offline.
          const answer = yield* Cache.get(ahead, key);
          if (complete && answer.unambiguous && sameJson(answer.tables, tables)) yield* check.save;
        }
        if (bridge.canReadAhead?.() === false) return null;
        return {
          accountId,
          source,
          features: copy.features,
          featureStatuses: copy.manifest.featureStatuses,
          variableTables: tables,
          text: copy.text,
          savedModelId: copy.from.modelId,
        };
      }
      // Startup never asks Onshape to fill a missing list, table, sketch or shape.
      if (savedFor !== undefined) return null;
      const [{ features, featureStatuses }, { tables: variableTables }] = yield* Effect.all(
        [Cache.get(listsAhead, key), Cache.get(ahead, key)],
        { concurrency: 2 },
      );
      if (bridge.canReadAhead?.() === false) return null;
      const needsText = wordlessReferences(features).size > 0;
      const text = !needsText
        ? null
        : yield* Cache.get(textAhead, key).pipe(
            Effect.timeout(TEXT_TIMEOUT),
            Effect.orElseSucceed(() => null),
          );
      if (needsText && text === null) return null;
      return { accountId, source, features, featureStatuses, variableTables, text };
    });
  });

  /** Main at one microversion, without its shapes. */
  const readMain = Effect.fn("CadMirror.readMain")(function* (
    studio: PartStudioReads.PartStudio,
    accountId: OnshapeUserId,
    current: OnshapeMicroversionId,
    {
      neededTables,
      expected,
      asksForUsers = true,
      picked,
      namesAtCurrent,
      linked,
      sizeFeatures,
    }: {
      readonly sizeFeatures?: Sent["sizeFeatures"];
      readonly linked?: {
        readonly variables: Picked["variables"];
        readonly features?: Picked["features"];
        readonly names?: Picked["names"];
      };
      readonly namesAtCurrent?: Picked["names"] | undefined;
      readonly neededTables: Parameters<PartStudioReads.Reads["variables"]>[1];
      readonly expected?: OnshapeMicroversionId | undefined;
      readonly asksForUsers?: boolean;
      readonly picked?: boolean | undefined;
    },
  ) {
    const reads = PartStudioReads.make(bridge, studio, accountId);
    const early =
      linked ??
      (picked ? yield* readPicked(reads, studio, accountId, current, neededTables) : null);
    const { microversionId, mainAt, variableTables, studioTables, tablesRead, unambiguous } =
      early?.variables ?? (yield* reads.variables(current, neededTables));
    // Reading the variables follows main when it changes, so the first check does not cover this.
    yield* requireMain(microversionId, expected);
    if (unambiguous && tablesRead && studioTables.length)
      yield* copies.tableCheck({ ...studio, microversionId }, accountId, variableTables).save;
    const isEditable = new Set(studioTables.map(({ elementId }) => elementId));
    const fixedStudios = variableTables.flatMap((table) => {
      const elementId = studioInDocument(table, studio.documentId);
      return elementId === null || isEditable.has(elementId) ? [] : elementId;
    });
    const {
      partStudio: name,
      tabVersion,
      nameOf,
    } = early?.names ??
    (microversionId === current ? namesAtCurrent : undefined) ??
    (yield* reads.names(microversionId, [
      ...studioTables.map(({ elementId }) => elementId),
      ...fixedStudios,
    ]));
    const source = { ...studio, microversionId };
    const [{ features, ...list }, usedBy] = yield* Effect.all(
      [
        early?.features
          ? Effect.succeed(early.features)
          : (sizeFeatures ?? reads.features(microversionId)),
        findTableUsers(
          source,
          accountId,
          asksForUsers ? studioTables.map(({ elementId }) => elementId) : [],
        ),
      ],
      { concurrency: 2 },
    );
    const variableStudios = studioTables.map((table) => ({
      ...table,
      name: nameOf(table.elementId) ?? "Variable Studio",
      ...usedBy(table.elementId),
    }));
    const fixedStudioNames = Object.fromEntries(
      fixedStudios.flatMap((elementId) => {
        const known = nameOf(elementId);
        return known === null ? [] : [[elementId, known]];
      }),
    );
    const manifest = {
      formatVersion: 1,
      name,
      source,
      ...(tabVersion !== null && { tabVersion }),
      mainAt,
      accountId,
      ...list,
      ...(lacksIds(features) ? { idsMissing: true as const } : {}),
      ...(Object.keys(fixedStudioNames).length > 0 && { fixedStudioNames }),
    } as const;
    return { features, variableTables, variableStudios, tablesRead, manifest };
  });

  // The size check reads only the original selection. A switch can leave a
  // different tab selected, even with the same table and document version.
  const sizeReadback = (
    before: LocalCopies.StoredTab,
    sent: Sent,
    current: OnshapeMicroversionId,
  ) =>
    sent.readBackSizesAt === current &&
    before.manifest?.accountId === sent.accountId &&
    before.manifest.apiVersion === OnshapeApiVersion.literal &&
    before.manifest.apiVersion === sent.apiVersion &&
    sameJson(before.manifest.source, sent.plan.source) &&
    (before.placementSince ?? historySinceOf(before)) === sent.historySince;

  // Reuse the checked tab only for the exact copy the click came from.
  // In particular, another tab can have become selected while Send was running.
  const fromMerge = (
    before: LocalCopies.StoredTab,
    sent: Sent,
    current: OnshapeMicroversionId,
  ): Effect.Success<ReturnType<typeof readMain>> | null => {
    const { merged } = sent;
    const { manifest } = before;
    if (!manifest || !merged || merged.microversionId !== current) return null;
    const { source } = manifest;
    const old = [sent, ...(sent.siblings ?? [])].find((one) => sameJson(one.plan.source, source));
    if (
      !old ||
      manifest.accountId !== sent.accountId ||
      manifest.apiVersion !== OnshapeApiVersion.literal ||
      manifest.apiVersion !== sent.apiVersion ||
      (before.placementSince ?? historySinceOf(before)) !== old.historySince
    )
      return null;
    const tab = merged.tabs.find(({ elementId }) => elementId === source.elementId);
    if (!tab) return null;
    const { features, libraryVersion, serializationVersion, featureStatuses } = tab;
    const variableStudios = before.variableStudios.map((studio) => {
      const checked = merged.variableStudios.find((one) => one.elementId === studio.elementId);
      return checked ? { ...studio, variables: checked.variables } : studio;
    });
    // A Part Studio can reference only a subset of a Variable Studio. Replace
    // evaluated results as well as expressions, including dependent rows.
    const variableTables =
      tab.variableTables ??
      before.variableTables.map((table) => {
        const studio = merged.variableStudios.find(
          (one) => one.elementId === changeableStudioOf(table),
        );
        if (!studio) return table;
        return {
          ...table,
          variables: table.variables.map((row) => {
            const checked = studio.variables.find((one) => one.name === row.name);
            return checked ? { ...row, ...checked } : row;
          }),
        };
      });
    return {
      features,
      variableStudios,
      variableTables,
      tablesRead: before.tablesRead,
      manifest: {
        formatVersion: manifest.formatVersion,
        mainAt: merged.mainAt,
        name: manifest.name,
        accountId: manifest.accountId,
        apiVersion: manifest.apiVersion,
        source: { ...source, microversionId: current },
        libraryVersion,
        serializationVersion,
        featureStatuses,
        isRolledToEnd: true as const,
        ...(lacksIds(features) && { idsMissing: true as const }),
        ...(manifest.fixedStudioNames && { fixedStudioNames: manifest.fixedStudioNames }),
      },
    };
  };

  // A document change alone is not a reason to rebuild an independent studio.
  // Custom and derived features can change without the tab itself changing.
  const checkTab = Effect.fnUntraced(function* (
    copy: LocalCopies.OpenCopy,
    current: OnshapeMicroversionId,
  ) {
    const { manifest } = copy;
    if (
      !manifest ||
      manifest.source.microversionId === current ||
      manifest.idsMissing ||
      !copy.tablesRead ||
      manifest.apiVersion !== OnshapeApiVersion.literal ||
      !standsAlone(copy.baseFeatures)
    )
      return null;
    const reads = PartStudioReads.make(bridge, manifest.source, manifest.accountId);
    const mainAt = DateTime.formatIso(yield* DateTime.now);
    const names = yield* reads.names(current, "all");
    if (!names.tabVersion) return { names, unchanged: null };
    // A merge receipt identifies the document, not the tab. Look back at
    // that exact document only when Main has since moved and can be compared.
    const before =
      manifest.tabVersion ??
      (yield* reads.names(manifest.source.microversionId, []).pipe(
        Effect.map((old) => old.tabVersion),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      ));
    if (names.tabVersion !== before) return { names, unchanged: null };
    // Only nextDraft knows whether we are retaining or discarding the draft.
    const { unseenReferences: _seen, ...base } = manifest;
    const variableStudios = copy.variableStudios.map((studio) => ({
      ...studio,
      name: names.nameOf(studio.elementId) ?? studio.name,
    }));
    const unchanged = {
      features: copy.baseFeatures,
      variableStudios,
      variableTables: copy.variableTables,
      tablesRead: copy.tablesRead,
      manifest: {
        ...base,
        tabVersion: names.tabVersion,
        name: names.partStudio,
        source: { ...manifest.source, microversionId: current },
        mainAt,
      },
    };
    return { names, unchanged };
  });

  // Keep only Onshape answers, never a draft, its recovered ids or its edit history.
  type Picked = {
    variables: Effect.Success<ReturnType<PartStudioReads.Reads["variables"]>>;
    names: Effect.Success<ReturnType<PartStudioReads.Reads["names"]>>;
    features: Effect.Success<ReturnType<PartStudioReads.Reads["features"]>>;
  };
  const recent = new Map<string, Picked>();
  const readPicked = Effect.fn("CadMirror.readPicked")(function* (
    reads: PartStudioReads.Reads,
    studio: PartStudioReads.PartStudio,
    accountId: OnshapeUserId,
    current: OnshapeMicroversionId,
    needed: ReadonlyArray<OnshapeElementId>,
  ) {
    const { documentId, workspaceId, elementId } = studio;
    const key = [accountId, documentId, workspaceId, elementId].join(" ");
    const known = recent.get(key);
    if (known?.variables.microversionId === current) return known;

    // A different document version can change feature states and the contents of editable tables.
    // A custom or derived feature can also depend on a tab whose version is not in this one.
    const names = yield* Effect.cached(reads.names(current, "all"));
    const first = Effect.gen(function* () {
      if (
        known?.names.tabVersion &&
        standsAlone(known.features.features) &&
        (yield* names).tabVersion === known.names.tabVersion
      )
        return { tables: known.variables.variableTables, unambiguous: false };
      const prepared = yield* Cache.getOption(
        ahead,
        new Pick({ ...studio, accountId, microversionId: current }),
      ).pipe(Effect.orElseSucceed(Option.none));
      return Option.isSome(prepared) ? prepared.value : yield* reads.readPick;
    });
    const pick = new Pick({ ...studio, accountId, microversionId: current });
    const pinned = Cache.getOption(listsAhead, pick).pipe(
      Effect.orElseSucceed(Option.none),
      Effect.flatMap((cached) =>
        Option.isSome(cached) ? Effect.succeed(cached.value) : Cache.get(listsAhead, pick),
      ),
    );
    const [variables, tabs, list] = yield* Effect.all(
      [reads.variables(current, needed, first), names, pinned],
      { concurrency: 3 },
    );
    const { microversionId } = variables;
    const [finalNames, features] =
      current === microversionId
        ? [tabs, list]
        : yield* Effect.all([reads.names(microversionId, "all"), reads.features(microversionId)], {
            concurrency: 2,
          });
    const result = { variables, names: finalNames, features };
    if (variables.tablesRead && !lacksIds(features.features)) {
      recent.delete(key);
      if (recent.size >= 6) recent.delete(recent.keys().next().value!);
      recent.set(key, result);
    }
    return result;
  });

  // A link into an empty chat can read a pinned shape before the workspace
  // tables are verified. None of it may land if Main moves in the meantime.
  const readLink = Effect.fn("CadMirror.readLink")(function* (key: Pick) {
    const { accountId, microversionId: current, ...studio } = key;
    const reads = PartStudioReads.make(bridge, studio, accountId);
    const { pick, shape, linkOnly } = yield* savedPart(
      { ...studio, microversionId: current },
      accountId,
    );
    const saved = pick ?? linkOnly;
    if (saved) return { saved, link: null, variables: null };
    const pinned = Effect.gen(function* () {
      const microversionId = current;
      const list = yield* reads.features(microversionId);
      const { features } = list;
      const mesh =
        features.length && !shape
          ? yield* Effect.forkScoped(geometry(reads, microversionId), { startImmediately: true })
          : null;
      return { features: list, mesh };
    });
    const first = yield* Scope.fork(yield* Effect.scope);
    const pending = yield* pinned.pipe(Effect.forkIn(first), Scope.provide(first));
    const variables = yield* reads.variables(current, []);
    if (variables.microversionId !== current) {
      yield* Scope.close(first, Exit.void);
      return { saved: null, link: null, variables };
    }
    const part = yield* Fiber.join(pending);
    const main = yield* readMain(studio, accountId, current, {
      linked: { variables, features: part.features },
      neededTables: [],
      asksForUsers: false,
    });
    // An account-wide refusal can also stop the next required read. Verify
    // the workspace and tab before asking for any optional information.
    const text = wordlessReferences(main.features).size
      ? yield* sketchFor(reads, key).pipe(
          Effect.timeout(TEXT_TIMEOUT),
          Effect.orElseSucceed(() => null),
          Effect.forkScoped,
        )
      : null;
    const makers = part.mesh
      ? yield* Effect.forkScoped(reads.faceMakers(current, main.features))
      : null;
    const users = yield* Effect.forkScoped(
      findTableUsers(
        { ...studio, microversionId: current },
        accountId,
        variables.studioTables.map(({ elementId }) => elementId),
      ),
    );
    // A second chat can adopt the first model only while its exact file and
    // source still exist. If the first build fails or disappears, try again.
    const building = yield* Semaphore.make(1);
    let from: { syncedThreadId: ThreadId; modelId: string } | undefined;
    const save = Effect.fnUntraced(function* (input: Parameters<typeof models.save>[0]) {
      if (
        from &&
        (yield* models.adoptSynced({
          threadId: input.threadId,
          base: { elementId: studio.elementId, microversionId: current },
          from,
        }))
      )
        return;
      const file = yield* models.save(input);
      if (file) from = { syncedThreadId: input.threadId, modelId: file.modelId };
    }, building.withPermit);
    return {
      saved: null,
      link: { shape, mesh: part.mesh, main, text, makers, users, save },
      variables,
    };
  });

  // Keep only in-flight reads of this exact version. An open that followed
  // Main must never supply its answer to a later caller at the original key.
  const links: RcMap.RcMap<
    Pick,
    Effect.Success<ReturnType<typeof readLink>>,
    Effect.Error<ReturnType<typeof readLink>>
  > = yield* RcMap.make({
    lookup: (key: Pick) =>
      readLink(key).pipe(
        Effect.tap(({ link }) => (link ? Effect.void : RcMap.invalidate(links, key))),
      ),
  });

  /**
   * Reads all of main at one microversion and makes it the thread's copy. Everything that decides
   * whether the draft may be replaced is checked again under the lock, because Onshape can take
   * long enough to answer for someone to edit the draft meanwhile.
   */
  const replaceCopy = Effect.fn("CadMirror.replaceCopy")(function* (input: {
    readonly threadId: ThreadId;
    readonly studio: PartStudioReads.PartStudio;
    readonly accountId: OnshapeUserId;
    readonly current?: OnshapeMicroversionId;
    readonly pickedAt?: string;
    readonly prepare?: PreparePart | undefined;
    /** Null when the thread has no copy, or has one that is damaged and may be replaced. */
    readonly opened: LocalCopies.OpenCopy | null;
    readonly discardRevision: number | undefined;
    readonly expectedMicroversionId?: OnshapeMicroversionId | undefined;
    readonly leavesWork?: boolean;
    readonly keep?: CadSyncInput["keep"];
    readonly sent?: Sent | undefined;
    readonly alreadyAdded?: AlreadyAdded | undefined;
    readonly only?: OnlyInPlaceOf | undefined;
    /** As the user asked for it. Unlike `only`, this waits for all of the part. */
    readonly onlyIfEmpty?: boolean | undefined;
    /** The version whose model is stored already. Its shape cannot have changed, and asking costs a lot. */
    readonly shapeKnownAt?: OnshapeMicroversionId;
  }) {
    const { threadId, studio, discardRevision } = input;
    const source = input.opened?.manifest?.source;
    const selecting =
      input.only?.picked &&
      source &&
      discardRevision === undefined &&
      source.documentId === studio.documentId &&
      source.workspaceId === studio.workspaceId &&
      source.elementId !== studio.elementId &&
      input.opened?.manifest?.accountId === input.accountId;
    const kept = selecting
      ? input.opened?.document?.others.find(
          (tab) => tab.manifest?.source.elementId === studio.elementId,
        )
      : undefined;
    if (kept?.manifest) {
      return yield* copyLock.withLock(
        threadId,
        input.only!.during(
          Effect.gen(function* () {
            const latest = yield* openExisting(threadId);
            if (latest.revision !== input.only!.revision || latest.problem !== null)
              return yield* refuse("draft-changed");
            const tab = latest.document?.others.find(
              (one) => one.manifest?.source.elementId === studio.elementId,
            );
            if (!tab?.manifest) return yield* refuse("draft-changed");
            yield* requireMain(tab.manifest.source.microversionId, input.expectedMicroversionId);
            const reads = PartStudioReads.make(bridge, studio, input.accountId);
            const base = tab.manifest.source;
            yield* models.dropSynced({
              threadId,
              base,
              partsWithoutShape: null,
              isSamePart: false,
            });
            const revision = yield* copies.save(
              threadId,
              latest,
              { ...tab, faceMakersKnown: false },
              {
                author: "user",
                history: "continue",
                selecting: tab,
              },
            );
            yield* leaveShape(threadId);
            yield* readShapeLater(threadId, reads, base, tab.baseFeatures);
            yield* readSketchText(threadId, reads, base, tab.baseFeatures, input.accountId);
            return revision;
          }).pipe(Effect.uninterruptible),
        ),
      );
    }
    const current =
      input.current ?? (yield* PartStudioReads.make(bridge, studio, input.accountId).microversion);
    const checked =
      input.sent && input.opened && isOf(input.opened, studio)
        ? fromMerge(input.opened, input.sent, current)
        : null;
    const sizes =
      input.sent &&
      input.opened &&
      isOf(input.opened, studio) &&
      sizeReadback(input.opened, input.sent, current)
        ? input.sent
        : null;
    const tab =
      !input.sent && !input.only && input.opened && input.shapeKnownAt && isOf(input.opened, studio)
        ? yield* checkTab(input.opened, current)
        : null;
    const unchanged = tab?.unchanged;
    // A link or assembly pick into an empty chat has no edits or history to
    // reconcile. Main has already been checked for the signed-in account.
    const linkKey = new Pick({ ...studio, microversionId: current, accountId: input.accountId });
    const direct = !input.opened && !input.only && input.pickedAt !== undefined;
    // A saved copy can still be waiting for the sibling scan or sketch text.
    // Join it first so both chats see the same result when that read finishes.
    const opening = direct ? yield* RcMap.get(links, linkKey) : undefined;
    const saved =
      !input.opened && input.only?.picked
        ? (yield* savedPart({ ...studio, microversionId: current }, input.accountId)).pick
        : opening?.saved;
    const link = opening?.link;
    const { features, variableTables, variableStudios, tablesRead, manifest } =
      saved ??
      link?.main ??
      checked ??
      unchanged ??
      (yield* readMain(studio, input.accountId, current, {
        namesAtCurrent: tab?.names,
        sizeFeatures: sizes?.sizeFeatures,
        // A draft with values must not look as if its table was gone.
        neededTables:
          (discardRevision === undefined || input.sent !== undefined) &&
          isOf(input.opened, studio) &&
          changesVariables(input.opened)
            ? input.opened.variableStudios.map(({ elementId }) => elementId)
            : [],
        expected: input.expectedMicroversionId,
        ...(opening?.variables && { linked: { variables: opening.variables } }),
        asksForUsers: input.only === undefined,
        picked: input.only?.picked,
      }));
    const { microversionId } = manifest.source;
    const reads = PartStudioReads.make(bridge, studio, input.accountId);

    if (link && input.prepare && features.length && tablesRead && !manifest.idsMissing) {
      const prepare = input.prepare;
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const text = link.text ? yield* Fiber.join(link.text) : null;
          if (link.text && !text?.length) return;
          yield* prepare({
            accountId: input.accountId,
            source: manifest.source,
            features,
            featureStatuses: manifest.featureStatuses,
            variableTables,
            text,
          });
        }),
      );
    }

    /** What becomes of the draft and its history, or a refusal when that would drop edits. */
    const nextDraft = Effect.fnUntraced(function* (copy: LocalCopies.OpenCopy | null) {
      if (input.onlyIfEmpty === true && copy !== null) return yield* refuse("has-a-cad");
      if (input.only !== undefined) {
        const isAsKnown = input.only.revision === (copy?.revision ?? null);
        if (!isAsKnown || (copy !== null && copy.problem !== null))
          return yield* refuse("draft-changed");
      }
      if (input.leavesWork && copy !== null && holdsWork(copy))
        return yield* refuse("draft-has-edits");
      const knownVersion = copy?.manifest?.source.microversionId;
      const known = isOf(copy, studio) ? copy.baseFeatures : null;
      const baseFeatures = known === null ? features : withIdsFrom(known, features);
      const startOver = {
        baseFeatures,
        workingFeatures: baseFeatures,
        variableChanges: [],
        partLooks: [],
        unseen: {},
        history: "start over",
      } as const;
      if (input.sent && (!copy || copy.hasRefusedEdits || copy.problem !== null))
        return yield* refuse("draft-changed");
      if (copy === null) return startOver;
      if (selecting) {
        const tabs = [copy, ...(copy.document?.others ?? [])];
        const variableChanges = LocalCopies.sharedValues({ variableStudios }, tabs);
        if (variableChanges === null) return yield* refuse("draft-has-edits");
        return { ...startOver, variableChanges };
      }
      if (input.sent && known && canMoveEdits(copy, input.sent)) {
        const move = afterSend(input.sent, copy, {
          baseFeatures,
          variableStudios,
          source: manifest.source,
        });
        const moved = yield* move(copy);
        const revision = input.sent.plan.draftRevision;
        return {
          ...moved,
          baseFeatures,
          unseen: joinReferences([copy.manifest?.unseenReferences, referencesWithoutIds(known)]),
          history: () =>
            copies.rebaseHistory(
              threadId,
              copy,
              { baseFeatures, ...moved },
              { after: revision },
              (edits) => move(edits, "history"),
            ),
        };
      }
      yield* requireRevision(copy, input.keep?.revision ?? discardRevision);
      if (input.keep && copy.hasRefusedEdits) return yield* refuse("draft-changed");
      // Only edits already visible in this tab can be covered by its conflict question.
      if (input.keep && copy.document) {
        for (const other of copy.document.others) {
          const shared = other.variableStudios.filter(
            ({ elementId }) =>
              other.variableChanges.some((row) => row.elementId === elementId) &&
              variableStudios.some((table) => table.elementId === elementId),
          );
          if (!hasSameTables(copy.variableStudios, shared))
            return yield* refuse("shared-table-changed");
        }
      }
      if (discardRevision !== undefined && hasEdits(copy)) return startOver;
      // Only another tab changed, so the edits still fit, and so do the versions to undo or redo to.
      // The base stays the one they were made on, apart from ids it was missing.
      if (
        known !== null &&
        sameFeatureJson(known, features) &&
        ((!changesVariables(copy) &&
          !(input.keep && copy.document?.others.some(changesVariables))) ||
          hasSameTables(variableStudios, copy.variableStudios))
      )
        return {
          baseFeatures: withIdsFrom(features, known),
          workingFeatures: copy.workingFeatures,
          variableChanges: copy.variableChanges,
          partLooks: looksOf(copy),
          // At another version, someone may have changed what this base does not know.
          unseen: joinReferences([
            copy.manifest?.unseenReferences,
            knownVersion === microversionId ? {} : referencesWithoutIds(known),
          ]),
          history: "continue",
        } as const;
      if (
        input.keep &&
        known !== null &&
        holdsWork(copy) &&
        copy.manifest?.apiVersion === manifest.apiVersion
      ) {
        const main = {
          baseFeatures,
          variableStudios,
          source: manifest.source,
          alreadyAdded: input.alreadyAdded,
        };
        const moved = yield* rebaseExternal(
          copy,
          main,
          copy,
          microversionId,
          input.keep.resolution?.use,
        );
        // A row that was given to main must not come back through another tab's undo step.
        const useMain = input.keep.resolution?.use === "main";
        const accepted =
          useMain && copy.document
            ? copy.variableChanges.filter(
                (row) =>
                  copy.document?.others.some((tab) =>
                    tab.variableStudios.some((table) => table.elementId === row.elementId),
                  ) &&
                  findValueConflicts({
                    base: copy.variableStudios,
                    main: variableStudios,
                    changes: [row],
                  }).length > 0,
              )
            : [];
        return {
          ...moved,
          baseFeatures,
          unseen: joinReferences([copy.manifest?.unseenReferences, referencesWithoutIds(known)]),
          // Only run this after checking the revision again, inside the copy lock.
          history: (parked: readonly LocalCopies.StoredTab[]) =>
            copies
              .rebaseHistory(
                threadId,
                copy,
                { baseFeatures, ...moved },
                input.keep?.restartHistoryAt !== undefined,
                (edits) =>
                  rebaseExternal(
                    copy,
                    main,
                    edits,
                    microversionId,
                    "local",
                    useMain ? copy.variableChanges : [],
                  ),
                parked,
                accepted,
              )
              .pipe(
                Effect.mapError((error) =>
                  error.reason === "draft-has-edits"
                    ? new CadRequestError({ reason: error.reason, syncHistoryAt: microversionId })
                    : error,
                ),
              ),
        };
      }
      return discardRevision === undefined && holdsWork(copy)
        ? yield* refuse("draft-has-edits")
        : startOver;
    });
    const planned = yield* nextDraft(input.opened);
    // A parked tab needs its own inserted variables and shape source at the same version.
    // Read only the tabs sharing a changed table, before taking the copy lock.
    const parked: LocalCopies.StoredTab[] = [];
    if (input.keep && typeof planned.history === "function" && input.opened?.document) {
      for (const other of input.opened.document.others) {
        if (
          !changesVariables(other) &&
          !changesVariables(input.opened) &&
          !other.variableChanges.length
        )
          continue;
        const shared = other.variableStudios.filter(({ elementId }) =>
          variableStudios.some((table) => table.elementId === elementId),
        );
        if (hasSameTables(variableStudios, shared)) continue;
        if (!other.manifest) return yield* refuse("shared-table-changed");
        const { microversionId: _old, ...part } = other.manifest.source;
        const fresh = yield* readMain(part, input.accountId, microversionId, {
          expected: microversionId,
          neededTables: other.variableStudios.map(({ elementId }) => elementId),
          asksForUsers: false,
        });
        // This sync has no authority to decide conflicts in an unrelated part or table.
        const expected = other.variableStudios.map(
          (table) => variableStudios.find((one) => one.elementId === table.elementId) ?? table,
        );
        if (
          fresh.manifest.apiVersion !== other.manifest.apiVersion ||
          !sameFeatureJson(other.baseFeatures, fresh.features) ||
          fresh.variableStudios.length !== expected.length ||
          !hasSameTables(fresh.variableStudios, expected)
        )
          return yield* refuse("shared-table-changed");
        const refreshed = LocalCopies.project(
          { variableStudios, variableChanges: planned.variableChanges },
          {
            ...other,
            manifest: {
              ...fresh.manifest,
              ...noted(
                joinReferences([
                  other.manifest.unseenReferences,
                  referencesWithoutIds(other.baseFeatures),
                ]),
              ),
              syncedAt: DateTime.formatIso(yield* DateTime.now),
            },
            baseFeatures: withIdsFrom(fresh.features, other.baseFeatures),
            variableTables: fresh.variableTables,
            variableStudios: fresh.variableStudios,
            tablesRead: fresh.tablesRead,
            faceMakersKnown: false,
          },
        );
        if (!refreshed) return yield* refuse("shared-table-changed");
        parked.push(refreshed);
      }
    }

    const keepsShape = input.shapeKnownAt === microversionId;
    const merged =
      checked && input.sent?.plan.source.elementId === studio.elementId
        ? input.sent.merged
        : undefined;
    const reuse = saved ?? (features.length ? link?.shape : null);
    const from =
      reuse?.from ??
      (merged?.modelId
        ? { batchId: merged.batchId, modelId: merged.modelId }
        : unchanged && source
          ? { before: source }
          : null);
    const isShapeLater =
      (input.only !== undefined || !!reuse || !!checked || !!sizes || !!unchanged) &&
      features.length > 0;
    // A new Part Studio has nothing to draw yet. Without a model there are no faces to ask about.
    const { shape, partsWithoutShape } =
      keepsShape || features.length === 0 || isShapeLater
        ? { shape: null, partsWithoutShape: isShapeLater ? null : 0 }
        : link?.mesh
          ? yield* Fiber.join(link.mesh)
          : yield* geometry(reads, microversionId);
    const makers =
      shape === null
        ? { faceFeatureIds: new Map<string, never>() }
        : link?.makers
          ? yield* Fiber.join(link.makers)
          : yield* reads.faceMakers(microversionId, features);
    const syncedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* Effect.gen(function* () {
      const latest = yield* openToReplace(threadId, discardRevision);
      const { baseFeatures, workingFeatures, variableChanges, partLooks, unseen, history } =
        yield* nextDraft(latest);
      const versions = typeof history === "function" ? yield* history(parked) : history;
      const isSamePart = isOf(latest, studio);
      const drawing =
        checked && latest && input.sent && fromMerge(latest, input.sent, current)
          ? keepDrawing(input.sent, latest, manifest.source, baseFeatures)
          : {};
      const adopted =
        from &&
        (yield* models.adoptSynced({
          threadId,
          base: { elementId: studio.elementId, microversionId },
          ...drawing,
          from,
        }));
      if (shape !== null) {
        yield* (link?.save ?? models.save)({
          threadId,
          source: { _tag: "synced", base: { elementId: studio.elementId, microversionId } },
          microversionId,
          ...shape,
          ...(makers ?? { faceFeatureIds: new Map() }),
          isSamePart,
        });
      } else if (!keepsShape && !adopted) {
        yield* models.dropSynced({
          threadId,
          base: manifest.source,
          partsWithoutShape,
          ...drawing,
          isSamePart,
        });
      }
      const usedBy = link?.users.pollUnsafe() ? yield* Fiber.join(link.users) : null;
      const revision = yield* copies
        .save(
          threadId,
          latest,
          {
            manifest: {
              ...manifest,
              ...noted(unseen),
              syncedAt,
              ...(saved && input.pickedAt && { mainAt: input.pickedAt }),
            },
            baseFeatures,
            workingFeatures,
            variableTables,
            variableStudios: usedBy
              ? variableStudios.map((table) => ({ ...table, ...usedBy(table.elementId) }))
              : variableStudios,
            variableChanges,
            partLooks,
            tablesRead,
            faceMakersKnown:
              adopted && reuse
                ? reuse.faceMakersKnown
                : keepsShape || (adopted && unchanged)
                  ? (latest?.faceMakersKnown ?? false)
                  : makers !== null && !isShapeLater,
          },
          {
            author: "user",
            history: versions,
            // A checked merge supplies the raw branch list for these exact
            // parents. Recovered ids still belong only to this draft.
            directList: !unchanged && sameJson(features, baseFeatures),
            ...(selecting && { selecting: null }),
            discardDocument: discardRevision !== undefined && latest?.revision === discardRevision,
          },
        )
        .pipe(
          Effect.tap(() => leaveShape(threadId)),
          Effect.tap(() =>
            isShapeLater && !adopted
              ? readShapeLater(threadId, reads, manifest.source, features, merged)
              : Effect.void,
          ),
          // In one step, or a caller that leaves in between would keep the shape of the copy before this one coming.
          Effect.uninterruptible,
        );
      if (
        latest &&
        input.sent?.plan.variableChanges?.length &&
        (checked ||
          (input.sent.readBackSizesAt === manifest.source.microversionId &&
            !input.sent.plan.placed &&
            canMoveEdits(latest, input.sent))) &&
        !input.sent.plan.operations.length &&
        !input.sent.plan.otherParts?.length &&
        !input.sent.plan.partLooks?.length &&
        !operationsOf(latest).length &&
        !looksOf(latest).length &&
        hasSameTables(
          variableStudios,
          withValues(latest.variableStudios, input.sent.plan.variableChanges),
        ) &&
        hasSameTables(
          withValues(variableStudios, variableChanges),
          withValues(latest.variableStudios, latest.variableChanges),
        )
      ) {
        sentSizes.set(threadId, {
          ...(!input.sent.plan.placed && { drawingTarget: manifest.source }),
          carried: input.sent.plan.draftRevision !== latest.revision,
          // The row readback can carry a picture, never a stale edit or discard.
          before: checked ? latest.revision : null,
          after: revision,
          base: input.sent.plan.source,
          originals: checked
            ? originalsOf(latest.variableStudios, input.sent.plan.variableChanges)
            : [],
        });
      } else sentSizes.delete(threadId);
      if (input.sent?.onRebased && latest && typeof versions !== "string") {
        // A later edit can coalesce with the click. The last version through the
        // click is then the undo boundary, even if the click itself is gone.
        const after = input.sent.plan.draftRevision;
        const retained = latest.history.filter((one) => one.revision > after);
        input.sent.onRebased((before) => {
          if (before === latest.revision) return revision;
          const newer = retained.filter((one) => one.revision > before).length;
          return versions.versions[newer]!.revision;
        });
      }
      if (adopted && (checked || !(reuse ?? latest)?.faceMakersKnown))
        yield* readMakersLater(threadId, reads, manifest.source, baseFeatures);
      else if (
        adopted ||
        keepsShape ||
        (shape && makers && PartStudioReads.separateBodies(features))
      )
        yield* readBodiesLater(threadId, manifest.source, manifest.accountId);
      yield* readSketchText(
        threadId,
        reads,
        manifest.source,
        baseFeatures,
        manifest.accountId,
        // A verified size-only merge rewrites the table, not the sketch references.
        unchanged ||
          (checked &&
            sentSizes.get(threadId)?.drawingTarget &&
            latest &&
            sameJson(latest.baseFeatures, baseFeatures))
          ? source
          : undefined,
        saved?.text,
        link?.text
          ? Fiber.join(link.text)
          : direct && saved && !saved.text
            ? Cache.get(textAhead, linkKey).pipe(Effect.orElseSucceed(() => null))
            : undefined,
      );
      // The sketch and the sibling scan can outlast the mesh. Transfer their
      // lease before the import returns, without holding the copy lock for I/O.
      if (link && (!usedBy || (link.text && !link.text.pollUnsafe()))) {
        yield* Effect.gen(function* () {
          yield* RcMap.get(links, linkKey);
          if (!usedBy) {
            const found = yield* Fiber.join(link.users);
            if (variableStudios.some(({ elementId }) => "usedBy" in found(elementId))) {
              yield* copyLock.withLock(
                threadId,
                Effect.gen(function* () {
                  const latest = (yield* open(threadId))?.manifest;
                  if (
                    latest?.accountId !== manifest.accountId ||
                    !sameJson(latest.source, manifest.source)
                  )
                    return;
                  yield* copies.touch(threadId, { usedBy: found });
                  yield* announce(threadId);
                }),
              );
            }
          }
          if (link.text) yield* Fiber.await(link.text);
        }).pipe(
          Effect.scoped,
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not save the users of a Variable Studio.", { cause }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        );
      }
      return revision;
    }).pipe(
      (replace) => input.only?.during(replace) ?? replace,
      (replace) => copyLock.withLock(threadId, replace),
    );
  }, Effect.scoped);

  const importPartStudio = Effect.fn("CadMirror.importPartStudio")(function* (
    input: CadImportInput,
    only?: OnlyInPlaceOf,
    prepare?: PreparePart,
  ) {
    const { threadId, discardRevision } = input;
    const studio = PartStudioReads.parseTabUrl(input.url);
    if (Option.isNone(studio)) return yield* refuse("not-a-part-studio");
    return yield* Effect.gen(function* () {
      const opened = yield* copyLock.withLock(threadId, openToReplace(threadId, discardRevision));
      const accountId = yield* signedInAccount;
      // Ordinary clicks can reopen a retained draft offline. A named edit must also
      // match live main, even when replaceCopy can use the retained tab as-is.
      const pickedAt = DateTime.formatIso(yield* DateTime.now);
      const expectedMicroversionId = only?.expectedMicroversionId;
      if (expectedMicroversionId !== undefined) {
        const current = yield* PartStudioReads.make(bridge, studio.value, accountId).microversion;
        yield* requireMain(current, expectedMicroversionId);
      }
      return yield* replaceCopy({
        threadId,
        only,
        onlyIfEmpty: input.onlyIfEmpty,
        studio: studio.value,
        pickedAt,
        prepare,
        accountId,
        ...(expectedMicroversionId !== undefined && {
          expectedMicroversionId,
          current: expectedMicroversionId,
        }),
        opened,
        discardRevision,
      });
    }).pipe((run) => whileSyncing(threadId, run));
  });

  const startPart: CadMirror["Service"]["startPart"] = Effect.fn("CadMirror.startPart")(function* (
    { threadId, discardRevision },
    author,
  ) {
    const revision = yield* Effect.gen(function* () {
      const agrees = author === "user" ? discardRevision : undefined;
      const copy = yield* openToReplace(threadId, agrees);
      if (copy !== null) {
        yield* requireRevision(copy, agrees);
        if (author !== "user" || (agrees === undefined && holdsWork(copy)))
          return yield* refuse("draft-has-edits");
      }
      yield* models.dropSynced({
        threadId,
        base: null,
        partsWithoutShape: 0,
        isSamePart: false,
      });
      yield* leaveShape(threadId);
      return yield* copies.save(
        threadId,
        copy,
        {
          manifest: null,
          baseFeatures: [],
          workingFeatures: [],
          variableTables: [],
          variableStudios: [],
          variableChanges: [],
          tablesRead: true,
          faceMakersKnown: true,
        },
        { author, history: "start over" },
      );
    }).pipe(
      // A client that disconnects halfway would leave the old part without its model.
      Effect.uninterruptible,
      (start) => copyLock.withLock(threadId, start),
      // Waits for a running import or sync, which would otherwise replace the new part.
      (start) => whileSyncing(threadId, start),
    );
    return { revision };
  });

  const setTarget: CadMirror["Service"]["setTarget"] = Effect.fn("CadMirror.setTarget")(function* ({
    threadId,
    revision,
    url,
  }) {
    const studio = PartStudioReads.parseTabUrl(url);
    if (Option.isNone(studio)) return yield* refuse("not-a-part-studio");
    /** Checked again after reading Onshape, which can take long enough for someone to edit the part. */
    const openNew = Effect.gen(function* () {
      const copy = yield* openExisting(threadId);
      yield* requireRevision(copy, revision);
      return copy.baseFeatures.length > 0 || copy.document
        ? yield* refuse("already-in-onshape")
        : copy;
    });
    return yield* Effect.gen(function* () {
      yield* copyLock.withLock(threadId, openNew);
      const accountId = yield* signedInAccount;
      const current = yield* PartStudioReads.make(bridge, studio.value, accountId).microversion;
      const main = yield* readMain(studio.value, accountId, current, {
        neededTables: [],
      });
      if (main.features.length > 0)
        return yield* new CadTargetNotEmptyError({ featureCount: main.features.length });
      const syncedAt = DateTime.formatIso(yield* DateTime.now);
      const saved = yield* Effect.gen(function* () {
        const copy = yield* openNew;
        // The values were for tables of the place it goes away from.
        if (changesVariables(copy) && !hasSameTables(main.variableStudios, copy.variableStudios))
          return yield* refuse("draft-has-edits");
        const manifest = { ...main.manifest, syncedAt };
        return yield* copies.save(
          threadId,
          copy,
          {
            ...copy,
            manifest,
            variableTables: main.variableTables,
            variableStudios: main.variableStudios,
            tablesRead: main.tablesRead,
          },
          { author: "user", history: "continue" },
        );
      }).pipe((save) => copyLock.withLock(threadId, save));
      return { revision: saved };
    }).pipe((run) => whileSyncing(threadId, run));
  });

  /** A switch or edit after the click changes which tab owns the working files. Read every
   * retained tab at the verified merge, then stage the still-current document under the copy lock. */
  const refreshDocument = Effect.fn("CadMirror.refreshDocument")(function* (
    threadId: ThreadId,
    sent: Sent,
    expected: OnshapeMicroversionId,
  ) {
    const openTabs = Effect.fnUntraced(function* () {
      const copy = yield* openSynced(threadId);
      const tabs = [copy, ...(copy.document?.others ?? [])];
      const drafts = tabs.map(draftOf);
      if (
        !copy.document ||
        copy.problem !== null ||
        copy.hasRefusedEdits ||
        copy.revision <= sent.plan.draftRevision ||
        !matchesSend(sent, [sent, ...(sent.siblings ?? [])], drafts)
      )
        return yield* refuse("draft-changed");
      const parts = yield* Effect.forEach(tabs, (before, index) => {
        const click = sentForTab(sent, drafts[index]!);
        return click ? Effect.succeed({ before, click }) : Effect.fail(refuse("draft-changed"));
      });
      return { copy, parts };
    });
    const { parts } = yield* copyLock.withLock(threadId, openTabs());
    const current =
      sent.merged?.microversionId ??
      (yield* PartStudioReads.make(bridge, sent.plan.source, sent.accountId).microversion);
    yield* requireMain(current, expected);
    const answers = yield* Effect.forEach(
      parts,
      ({ before, click }) => {
        const { microversionId: _, ...studio } = click.plan.source;
        const checked = fromMerge(before, sent, current);
        if (checked) return Effect.succeed(checked);
        return readMain(studio, sent.accountId, current, {
          expected,
          sizeFeatures: sizeReadback(before, sent, current) ? sent.sizeFeatures : undefined,
          neededTables: before.variableStudios.map((table) => table.elementId),
          asksForUsers: false,
        });
      },
      { concurrency: 2 },
    );
    const syncedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Effect.gen(function* () {
      const { copy, parts: latest } = yield* openTabs();
      const tabs = yield* Effect.forEach(
        latest,
        Effect.fnUntraced(function* ({ before, click }) {
          const answer = answers.find(
            (one) => one.manifest.source.elementId === click.plan.source.elementId,
          );
          if (!answer) return yield* refuse("draft-changed");
          const { features, manifest, variableTables, variableStudios, tablesRead } = answer;
          const baseFeatures = withIdsFrom(before.baseFeatures, features);
          const move = afterSend(click, before, {
            baseFeatures,
            variableStudios,
            source: manifest.source,
          });
          const edits = yield* move(before);
          const unseen = joinReferences([
            before.manifest?.unseenReferences,
            referencesWithoutIds(before.baseFeatures),
          ]);
          return {
            before,
            next: {
              ...edits,
              baseFeatures,
              variableTables,
              variableStudios,
              tablesRead,
              faceMakersKnown: false,
              manifest: { ...manifest, ...noted(unseen), syncedAt },
            },
            move: (old: Parameters<typeof move>[0]) => move(old, "history"),
          };
        }),
      );
      const { manifest, baseFeatures } = tabs[0]!.next;
      const reads = PartStudioReads.make(bridge, manifest.source, sent.accountId);
      const merged =
        manifest.source.elementId === sent.plan.source.elementId &&
        fromMerge(tabs[0]!.before, sent, current)
          ? sent.merged
          : undefined;
      const drawing = merged
        ? keepDrawing(sent, tabs[0]!.before, manifest.source, baseFeatures)
        : {};
      let adopted = false;
      const drop = Effect.gen(function* () {
        if (merged?.modelId) {
          adopted = yield* models.adoptSynced({
            threadId,
            base: manifest.source,
            ...drawing,
            from: { batchId: merged.batchId, modelId: merged.modelId },
          });
        }
        if (!adopted)
          yield* models.dropSynced({
            threadId,
            base: manifest.source,
            ...drawing,
            partsWithoutShape: null,
            isSamePart: true,
          });
      });
      const revisionAt = yield* copies.saveSentDocument(
        threadId,
        copy,
        sent.plan.draftRevision,
        drop,
        tabs,
      );
      sent.onRebased?.(revisionAt);
      yield* leaveShape(threadId);
      if (adopted) yield* readMakersLater(threadId, reads, manifest.source, baseFeatures);
      else yield* readShapeLater(threadId, reads, manifest.source, baseFeatures, merged);
      yield* readSketchText(threadId, reads, manifest.source, baseFeatures, manifest.accountId);
    }).pipe(Effect.uninterruptible, (work) => copyLock.withLock(threadId, work));
  });

  const sync: CadMirror["Service"]["sync"] = Effect.fn("CadMirror.sync")(function* (input) {
    const { threadId, discardRevision: requested, leavesWork, keep, sent } = input;
    if (
      sent &&
      (input.expectedMicroversionId === undefined || requested !== sent.plan.draftRevision)
    )
      return yield* refuse("invalid-edit");
    if (keep && (requested !== undefined || leavesWork)) return yield* refuse("invalid-edit");
    const expectedMicroversionId =
      keep?.resolution?.microversionId ?? keep?.restartHistoryAt ?? input.expectedMicroversionId;
    if (keep?.restartHistoryAt !== undefined)
      yield* requireMain(keep.restartHistoryAt, expectedMicroversionId);
    yield* Effect.gen(function* () {
      const opened = yield* copyLock.withLock(threadId, openSynced(threadId));
      if (leavesWork && !isOf(opened, leavesWork)) return;
      if (leavesWork && holdsWork(opened)) return yield* refuse("draft-has-edits");
      // Drop only the draft the user saw. Pin its translated revision for
      // the second check under the copy lock after reading Main.
      const moved = sizesBeforeSend(threadId, opened.revision);
      const carried =
        !sent &&
        moved?.carried &&
        moved.before === requested &&
        opened.problem === null &&
        !opened.hasRefusedEdits;
      const discardRevision = carried ? opened.revision : requested;
      if (!sent || !canMoveEdits(opened, sent))
        yield* requireRevision(opened, keep?.revision ?? discardRevision);
      const { microversionId, ...studio } = opened.manifest.source;
      const { accountId, apiVersion, idsMissing } = opened.manifest;
      const mainAt = DateTime.formatIso(yield* DateTime.now);
      const current =
        sent?.merged?.microversionId ??
        (yield* PartStudioReads.make(bridge, studio, accountId).microversion);
      yield* requireMain(current, expectedMicroversionId);
      if (carried && current !== microversionId) return yield* refuse("draft-changed");
      // An older version of Weaver read it as its version of the API writes it, which cannot be applied.
      const isOfOlderApp = apiVersion !== OnshapeApiVersion.literal;
      const { synced } = yield* models.shapesOf(threadId, opened.manifest.source);
      const hasShape = synced === "same";
      const lacksTables =
        !opened.tablesRead &&
        opened.variableTables.some((table) => changeableStudioOf(table) !== null);
      if (current !== microversionId || idsMissing || isOfOlderApp || !hasShape || lacksTables)
        return yield* replaceCopy({
          threadId,
          studio,
          accountId,
          current,
          opened,
          discardRevision,
          keep,
          sent,
          alreadyAdded: input.alreadyAdded,
          expectedMicroversionId,
          leavesWork: leavesWork !== undefined,
          ...(hasShape && { shapeKnownAt: microversionId }),
        });

      const syncedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.gen(function* () {
        const latest = yield* openSynced(threadId);
        yield* requireRevision(latest, keep?.revision ?? discardRevision);
        if (discardRevision === undefined || !hasEdits(latest))
          return yield* copies.touch(threadId, { syncedAt, mainAt });
        const { unseenReferences: _seen, ...manifest } = latest.manifest;
        yield* copies.save(
          threadId,
          latest,
          {
            ...latest,
            // Whoever draws on it from here sees what it shows now.
            manifest: { ...manifest, syncedAt, mainAt },
            workingFeatures: latest.baseFeatures,
            variableChanges: [],
            partLooks: [],
          },
          { author: "user", history: "start over", discardDocument: true },
        );
      }).pipe((finish) => copyLock.withLock(threadId, finish));
    }).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "CadRequestError" &&
          error.reason === "draft-changed" &&
          !!sent &&
          !!expectedMicroversionId,
        () => refreshDocument(threadId, sent!, expectedMicroversionId!),
      ),
      (run) =>
        sent?.merged
          ? syncLock.withLock(threadId, run).pipe(Effect.ensuring(announce(threadId)))
          : whileSyncing(threadId, run),
    );
  });

  const noteMerge: CadMirror["Service"]["noteMerge"] = Effect.fn("CadMirror.noteMerge")(
    ({ threadId, draftRevision, source }) => copies.noteLanding(threadId, source, draftRevision),
    (note, { threadId }) => copyLock.withLock(threadId, note),
    Effect.catch((cause) =>
      Effect.logWarning("Could not note where a CAD part was merged.", { cause }),
    ),
  );

  const learnTabVersion: CadMirror["Service"]["learnTabVersion"] = Effect.fn(
    "CadMirror.learnTabVersion",
  )(function* ({ threadId }) {
    const { source, accountId, tabVersion } = (yield* copyLock.withLock(
      threadId,
      openSynced(threadId),
    )).manifest;
    if (tabVersion !== undefined) return;
    const { microversionId, ...studio } = source;
    const found = yield* PartStudioReads.make(bridge, studio, accountId).names(microversionId, []);
    if (found.tabVersion === null) return;
    const known = { tabVersion: found.tabVersion };
    yield* Effect.gen(function* () {
      const now = (yield* openSynced(threadId)).manifest;
      if (sameJson(now.source, source)) yield* copies.touch(threadId, known);
    }).pipe((note) => copyLock.withLock(threadId, note));
  });

  const readDraft: CadMirror["Service"]["readDraft"] = Effect.fn("CadMirror.readDraft")(function* ({
    threadId,
    withRestore,
  }) {
    const copy = yield* copyLock.withLock(threadId, openExisting(threadId));
    const restore = withRestore ? answerStart(copy)?.revision : undefined;
    return { ...draftOf(copy), ...(restore !== undefined && { restore }) };
  });

  const readDocument: CadMirror["Service"]["readDocument"] = Effect.fn("CadMirror.readDocument")(
    function* ({ threadId }) {
      const copy = yield* copyLock.withLock(threadId, openExisting(threadId));
      return [
        draftOf(copy),
        ...(copy.document?.others ?? []).map((tab) => draftOf({ ...tab, revision: copy.revision })),
      ];
    },
  );

  const inSteps: CadMirror["Service"]["inSteps"] = (threadId, edit) =>
    Effect.acquireUseRelease(
      Effect.map(Deferred.make<void>(), (ended) => {
        running.set(threadId, [...(running.get(threadId) ?? []), ended]);
        return ended;
      }),
      () => edit,
      (ended) => {
        const others = (running.get(threadId) ?? []).filter((one) => one !== ended);
        if (others.length > 0) running.set(threadId, others);
        else {
          running.delete(threadId);
          lastByAgent.delete(threadId);
        }
        return Deferred.succeed(ended, undefined);
      },
    );
  const settled: CadMirror["Service"]["settled"] = ({ threadId }) =>
    Effect.suspend(
      () =>
        Effect.forEach(running.get(threadId) ?? [], (ended) => Deferred.await(ended), {
          discard: true,
        }),
      // One can begin while another is waited for.
    ).pipe(Effect.repeat({ while: () => running.has(threadId) }), Effect.asVoid);

  // A message can take several saves. A newer user edit, another
  // message, a tab projection or an untracked save breaks the chain.
  const answerStart = (copy: LocalCopies.OpenCopy) => {
    const before = copy.history[0]?.answerBefore;
    if (before === undefined) return undefined;
    const answer = copy.requests.find((r) => r.before === before);
    if (
      !answer ||
      copy.document?.others.some((tab) =>
        tab.requests.some((r) => r.messageId === answer.messageId),
      )
    )
      return undefined;
    const at = copy.history.findIndex((v) => v.revision === before);
    return at > 0 &&
      copy.history
        .slice(0, at)
        .every((v) => v.author === "agent" && !v.documentStep && v.answerBefore === before)
      ? copy.history[at]
      : undefined;
  };

  const updateDraft: CadMirror["Service"]["updateDraft"] = Effect.fn("CadMirror.updateDraft")(
    function* (
      { threadId, revision, operations, variableChanges: wanted, partLooks, step },
      author,
      about,
    ) {
      // Before it waits for anything: by the time it is saved, the agent can be at the next message.
      const last = lastByAgent.get(threadId);
      const messageId =
        author !== "agent"
          ? null
          : about?.joinsLast && last?.revision === revision
            ? last.messageId
            : yield* asked.current(threadId);
      let restore: number | undefined;
      const saved = yield* Effect.gen(function* () {
        const copy = yield* openExisting(threadId);
        let restored: CadDraft["workingFeatures"] | undefined;
        if (about?.restoreAnswer !== undefined) {
          if (copy.revision !== revision) return yield* refuse("draft-changed");
          if (
            author !== "agent" ||
            step ||
            operations.length ||
            wanted ||
            partLooks ||
            about.joinsLast
          )
            return yield* refuse("invalid-edit");
          const target = about.restoreAnswer;
          const requested = copy.history.find((v) => v.revision === target);
          if (!requested) return yield* refuse("unknown-version");
          const before = answerStart(copy);
          if (!before || before.revision !== target)
            return yield* refuse(
              requested.contentId === copy.history[0]?.contentId
                ? "nothing-to-apply"
                : "draft-has-edits",
            );
          const prior = yield* copies.readVersion(threadId, before.fileId ?? before.contentId);
          // This is a whole saved list. A diff of the features alone
          // cannot describe moving an addition past another one.
          restored = regainIds(copy.baseFeatures, prior.features);
          wanted = prior.variableChanges;
          partLooks = prior.partLooks ?? [];
        }
        const sent = sizesBeforeSend(threadId, copy.revision);
        let values = wanted;
        if (copy.revision !== revision) {
          if (
            sent?.before !== revision ||
            copy.problem !== null ||
            copy.hasRefusedEdits ||
            operations.length ||
            partLooks?.length ||
            step ||
            about?.joinsLast ||
            !wanted
          )
            return yield* refuse("draft-changed");
          // Undo sends a whole version. A missing row there meant the old
          // base value. An agent names only the rows it is setting.
          const implicit = author === "user" ? sent.originals : copy.variableChanges;
          const requested = wanted;
          if (author === "user" || sent.carried)
            values = [
              ...requested,
              ...implicit.filter(
                ({ elementId, name }) =>
                  !requested.some((row) => row.elementId === elementId && row.name === name),
              ),
            ];
        }
        if (step) {
          if (operations.length || wanted || partLooks || about?.joinsLast)
            return yield* refuse("invalid-edit");
          return yield* copies.step(threadId, copy, step);
        }
        const workingFeatures = restored
          ? Result.succeed(restored)
          : applyOperations(copy.workingFeatures, operations);
        if (Result.isFailure(workingFeatures)) return yield* refuse(workingFeatures.failure);
        if (workingListProblem(copy.baseFeatures, workingFeatures.success) !== null)
          return yield* refuse("invalid-edit");
        let variableChanges = variableChangesOn(
          copy.variableStudios,
          values ?? copy.variableChanges,
        );
        if (variableChanges === null) return yield* refuse("invalid-edit");
        if (copy.revision !== revision && !sent?.carried) {
          // The old input cannot know about a different size just saved on
          // the new base. Keep it. Never replace a competing edit to this row.
          for (const row of variableChanges)
            if (
              copy.variableChanges.some(
                (other) => row.elementId === other.elementId && row.name === other.name,
              )
            )
              return yield* refuse("draft-changed");
          variableChanges = variableChangesOn(copy.variableStudios, [
            ...copy.variableChanges,
            ...variableChanges,
          ]);
          if (variableChanges === null) return yield* refuse("invalid-edit");
        }
        const idsIn = (tag: "add-feature" | "delete-feature") =>
          operations.flatMap((one) =>
            one._tag !== tag
              ? []
              : one._tag === "add-feature"
                ? one.feature.featureId
                : one.featureId,
          );
        const added = new Set(idsIn("add-feature"));
        const drawnAgain = new Set(idsIn("delete-feature").filter((id) => added.has(id)));
        // Another feature with the id of a deleted one is not the part that had the name.
        const inherited = looksOf(copy).filter(({ madeBy }) => !drawnAgain.has(madeBy));
        const next = {
          ...copy,
          workingFeatures: workingFeatures.success,
          variableChanges,
          partLooks: looksOn(workingFeatures.success, partLooks ?? inherited),
        };
        const request =
          author === "agent" && about?.restoreAnswer === undefined
            ? yield* noteRequest(threadId, copy, next, messageId)
            : null;
        const committed = yield* copies.saveAndOpen(threadId, copy, next, {
          author,
          history: "continue",
          request,
          ...about,
        });
        const now = committed.revision;
        restore = answerStart(committed)?.revision;
        if (sent && !restored && wanted && !operations.length && !partLooks?.length) {
          // Keep the drawing separately from the right to cross the merge.
          // An undo, a stale write, or a change to a carried draft consumes it.
          const crossed = copy.revision !== revision;
          sentSizes.set(threadId, {
            ...sent,
            after: now,
            ...((crossed || sent.carried || partLooks) && { before: null, originals: [] }),
          });
          yield* Effect.annotateCurrentSpan({
            crossed,
            retained: !!sent.drawingTarget,
            revision: now,
          });
        } else sentSizes.delete(threadId);
        if (author === "agent" && running.has(threadId))
          lastByAgent.set(threadId, { revision: now, messageId });
        const sizes = !!wanted || committed.variableChanges.length > 0;
        if ((sizes || operations.length) && !partLooks?.length)
          PubSub.publishUnsafe(edits, {
            threadId,
            saved: {
              sizes,
              draft: draftOf(committed),
              before: {
                workingFeatures: copy.workingFeatures,
                variableChanges: copy.variableChanges,
              },
            },
          });
        return now;
      }).pipe((edit) => copyLock.withLock(threadId, edit));
      yield* announce(threadId);
      return { revision: saved, ...(restore !== undefined && { restore }) };
    },
  );

  // Check the history and tables of a single copy. A tab switch or a sync
  // between two opens could otherwise supply half the answer each.
  const isDrawingCurrent: CadMirror["Service"]["isDrawingCurrent"] = Effect.fn(
    "CadMirror.isDrawingCurrent",
  )(function* (threadId, draft) {
    const copy = yield* copyLock.withLock(threadId, openExisting(threadId));
    return (
      copy.history.some(({ revision }) => revision === draft.revision) &&
      sameJson(copy.variableTables, draft.variableTables)
    );
  });

  const readHistory: CadMirror["Service"]["readHistory"] = Effect.fn("CadMirror.readHistory")(
    function* ({ threadId }) {
      const { history } = yield* copyLock.withLock(threadId, openExisting(threadId));
      const kept = new Set<number | null>(history.map(({ revision }) => revision));
      // Undo and redo end where the history does.
      return history.map(
        ({
          requests: _own,
          fileId: _file,
          documentStep: _step,
          answerBefore: _answer,
          ...version
        }) => ({
          ...version,
          undoTo: kept.has(version.undoTo) ? version.undoTo : null,
          redoTo: kept.has(version.redoTo) ? version.redoTo : null,
        }),
      );
    },
  );

  const readDraftVersion: CadMirror["Service"]["readDraftVersion"] = Effect.fn(
    "CadMirror.readDraftVersion",
  )(function* ({ threadId, revision }) {
    return yield* Effect.gen(function* () {
      const { history, baseFeatures } = yield* openExisting(threadId);
      const found = history.find((candidate) => candidate.revision === revision);
      if (found === undefined) return yield* refuse("unknown-version");
      const { requests: _own, fileId, answerBefore: _answer, ...version } = found;
      const { features, ...others } = yield* copies.readVersion(
        threadId,
        fileId ?? version.contentId,
      );
      return { ...version, workingFeatures: regainIds(baseFeatures, features), ...others };
    }).pipe((read) => copyLock.withLock(threadId, read));
  });

  const readStatus = Effect.fn("CadMirror.readStatus")(function* (threadId: ThreadId) {
    // Together, because an import stores the shape before the copy.
    const [copy, stored] = yield* Effect.gen(function* () {
      const opened = yield* open(threadId);
      const source = opened?.manifest?.source;
      if (source === undefined) return [opened, null] as const;
      return [opened, yield* models.shapesOf(threadId, source)] as const;
    }).pipe((read) => copyLock.withLock(threadId, read));
    // The oldest entry is the copy as synced or started, which is no edit, whoever started it.
    const byAgent = copy?.history.slice(0, -1).find(({ author }) => author === "agent");
    return {
      copy: copy && {
        onshape: copy.manifest && {
          name: copy.manifest.name,
          source: copy.manifest.source,
          syncedAt: copy.manifest.syncedAt,
          canMove: copy.baseFeatures.length === 0,
        },
        draftRevision: copy.revision,
        operationCount:
          operationsOf(copy).length +
          copy.variableChanges.length +
          looksOf(copy).length +
          otherParts(copy).reduce((sum, part) => sum + part.count, 0),
        ...(byAgent && { agentEditedAt: byAgent.savedAt }),
        workingFilesProblem: copy.problem,
        faceMakersKnown: copy.faceMakersKnown,
        ...(copy.variableStudios.some((table) => table.usedBy !== undefined) && {
          tableUsersKnown: true as const,
        }),
        ...(syncing.get(threadId)?.copy === 0 && { readingShapeOnly: true }),
        shapeStoredAt: stored?.storedAt ?? null,
        ...(stored?.shapeModelId && { shapeModelId: stored.shapeModelId }),
        partsWithoutShape: stored?.partsWithoutShape ?? 0,
      },
      syncing: syncing.has(threadId),
    } satisfies CadLocalCopyStatus;
  });

  /** Direct edits have no caller to announce them, so the working folder is watched meanwhile. */
  const status: CadMirror["Service"]["status"] = ({ threadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const directory = copies.workingDirectory(threadId);
        const announced = yield* PubSub.subscribe(changes);
        const saves = Stream.fromEffect(fs.makeDirectory(directory, { recursive: true })).pipe(
          Stream.flatMap(() =>
            // Announcing when the watch is ready covers a save made while there was none.
            fs.watch(directory, { onReady: () => PubSub.publishUnsafe(changes, threadId) }),
          ),
          // A full disk or a used-up watch limit passes. Until then, app edits still announce themselves.
          // The whole cause, because a watch that cannot start throws instead of failing.
          Stream.catchCause((cause) =>
            Stream.fromEffect(
              Effect.logWarning("The CAD working folder is not being watched.", { cause }).pipe(
                Effect.andThen(Effect.fail("not watching" as const)),
              ),
            ),
          ),
          Stream.retry(Schedule.spaced("2 seconds")),
          Stream.ignoreCause({ log: true }),
          Stream.as(undefined),
        );
        return Stream.make(undefined).pipe(
          Stream.concat(
            Stream.fromSubscription(announced).pipe(
              Stream.filter((changed) => changed === threadId),
              Stream.as(undefined),
              Stream.merge(saves),
              Stream.debounce(STATUS_DEBOUNCE),
            ),
          ),
          Stream.mapEffect(() => readStatus(threadId)),
          Stream.changesWith<CadLocalCopyStatus>(sameJson),
        );
      }),
    );

  const milestonesFailed = (cause: unknown) =>
    Effect.logError("The CAD milestones could not be read or saved.", { cause }).pipe(
      Effect.andThen(Effect.fail(refuse("storage-failed"))),
    );
  const baseOf = ({ manifest, baseFeatures, variableStudios }: Kept) => ({
    source: manifest?.source ?? null,
    baseFeatures,
    variableStudios,
  });

  /** The draft in `copy`, as a milestone's file holds it. */
  const describe = Effect.fnUntraced(function* (
    copy: Kept,
    milestoneId: CadMilestoneId,
    name: string | null,
    author: CadDraftAuthor,
  ) {
    const { revision, manifest, baseFeatures, workingFeatures } = copy;
    const { variableStudios: studios, variableChanges: changes } = copy;
    // Until its first merge a part can still go to another Part Studio, and its milestones go along.
    const home = baseFeatures.length === 0 ? null : manifest;
    const milestone = {
      milestoneId,
      name,
      author,
      savedAt: DateTime.formatIso(yield* DateTime.now),
      draftRevision: revision,
      source: home?.source ?? null,
      partStudio: home?.name ?? null,
      featureCount: workingFeatures.length,
    };
    return {
      milestone,
      draft: {
        baseFeatures,
        workingFeatures,
        ...(looksOf(copy).length > 0 && { partLooks: looksOf(copy) }),
      },
      ...(changes.length > 0 && { variables: { studios, changes } }),
      requests: LocalCopies.requestsIn(copy),
      ...(manifest?.unseenReferences && { unseenReferences: manifest.unseenReferences }),
    };
  });

  /** Keeps the draft in `copy`. The caller holds the thread's lock, and announces it. */
  const keep = Effect.fn("CadMirror.keep")(function* (
    threadId: ThreadId,
    copy: LocalCopies.OpenCopy,
    name: string | null,
    author: CadDraftAuthor,
  ) {
    const id = CadMilestoneId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const described = yield* describe(copy, id, name, author);
    yield* kept
      .add(copies.milestonesDirectory(threadId), described)
      .pipe(Effect.catch(milestonesFailed));
    return { ...described.milestone, canRestore: true } satisfies CadMilestone;
  });

  /** Has the shape stay that the draft has now, for when a sync has made this state one to look at only. */
  const noteShape = (threadId: ThreadId, copy: Kept, milestoneId: CadMilestoneId) => {
    const { manifest, revision } = copy;
    const count = operationsOf(copy).length + copy.variableChanges.length + looksOf(copy).length;
    return models.noteDraftShape({
      threadId,
      milestoneId,
      draftRevision: revision,
      unchanged:
        // Below a rollback bar nothing is built, and the shape does not say so.
        !manifest?.isRolledToEnd || count > 0
          ? null
          : {
              base: manifest.source,
              describe: (modelId) =>
                ({
                  draftRevision: revision,
                  features: copy.workingFeatures.map(({ featureId, suppressed }) => {
                    const status = manifest.featureStatuses[featureId] ?? "UNKNOWN";
                    return {
                      featureId,
                      // All was built, so nothing else can be behind an unknown one.
                      status: suppressed ? "OK" : status === "UNKNOWN" ? "ERROR" : status,
                      message: null,
                      parameterId: null,
                    };
                  }),
                  stop: null,
                  leftOut: [],
                  modelId,
                }) satisfies CadLocalResult,
            },
    });
  };

  const stateOf = (one: Kept["requests"][number]) =>
    one.stateId ?? Milestones.requestStateId(one.messageId);

  /**
   * Keeps the draft as it was before the agent's first edit for a message, which the user can go back to,
   * and counts what it has changed since. The caller holds the thread's lock. An edit is worth more than
   * the way back, so it goes on without, and then no later edit may pass for the first one.
   */
  const noteRequest = Effect.fn("CadMirror.noteRequest")(
    function* (threadId: ThreadId, copy: Kept, next: Kept, messageId: MessageId | null) {
      if (messageId === null) return null;
      const folder = copies.requestsDirectory(threadId);
      const known = copy.requests.find((one) => one.messageId === messageId);
      const id = known
        ? stateOf(known)
        : Milestones.requestStateId(
            messageId,
            copy.document ? copy.manifest?.source.elementId : undefined,
          );
      if (known?.before === null) return { messageId, before: null, changes: null };
      if (known === undefined) {
        // One that is there already is from an edit that was never saved.
        yield* kept.remove(folder, id);
        yield* kept.add(folder, yield* describe(copy, id, null, "agent"), REQUEST_LIMIT);
        // On its own, because the edit must not wait for it. The draft's next shape takes longer.
        yield* Effect.suspend(() => noteShape(threadId, copy, id)).pipe(Effect.forkIn(scope));
        // We just stored this exact version under the copy lock.
        return { messageId, stateId: id, before: copy.revision, changes: changesSince(copy, next) };
      }
      const revision = known.before;
      const before = yield* kept.read(folder, id);
      if (before?.milestone.draftRevision !== revision)
        return { messageId, before: null, changes: null };
      const { draft, variables } = before;
      return {
        messageId,
        stateId: id,
        before: revision,
        changes: changesSince({ ...draft, variableChanges: variables?.changes ?? [] }, next),
      };
    },
    (note, _threadId, copy, _next, messageId) =>
      note.pipe(
        Effect.catch((cause) =>
          Effect.logError("The CAD draft before a message could not be kept.", { cause }).pipe(
            Effect.as(
              messageId && {
                messageId,
                // What is known of it stays, because the next edit may be able to read it.
                before: copy.requests.find((one) => one.messageId === messageId)?.before ?? null,
                changes: null,
              },
            ),
          ),
        ),
      ),
  );

  const findMilestone = Effect.fn("CadMirror.findMilestone")(function* ({
    threadId,
    milestoneId,
  }: CadReadMilestoneInput) {
    for (const folder of [
      copies.milestonesDirectory(threadId),
      copies.requestsDirectory(threadId),
    ]) {
      const found = yield* kept.read(folder, milestoneId).pipe(Effect.catch(milestonesFailed));
      if (found !== null) return found;
    }
    return yield* refuse("unknown-milestone");
  });

  const saveMilestone: CadMirror["Service"]["saveMilestone"] = Effect.fn("CadMirror.saveMilestone")(
    function* ({ threadId, revision, name }, author) {
      const milestone = yield* Effect.gen(function* () {
        const copy = yield* openExisting(threadId);
        yield* requireRevision(copy, revision);
        return yield* keep(threadId, copy, name, author);
      }).pipe((save) => copyLock.withLock(threadId, save), Effect.ensuring(announce(threadId)));
      return milestone;
    },
  );

  const milestoneDraft: CadMirror["Service"]["milestoneDraft"] = Effect.fn(
    "CadMirror.milestoneDraft",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const found = yield* findMilestone(input);
      const copy = yield* open(input.threadId);
      const now = copy !== null && Milestones.isOfBase(found, baseOf(copy)) ? copy : null;
      const features =
        now === null
          ? { ...found.draft, variableChanges: found.variables?.changes ?? [] }
          : { baseFeatures: now.baseFeatures, ...Milestones.draftOn(found, baseOf(now)) };
      return {
        draft: {
          ...features,
          manifest: now?.manifest ?? null,
          variableTables: now?.variableTables ?? [],
          variableStudios: now?.variableStudios ?? found.variables?.studios ?? [],
          revision: found.milestone.draftRevision,
          historySince: now === null ? found.milestone.draftRevision : historySinceOf(now),
          operations: operationsOf(features),
          workingFilesProblem: null,
        },
        canRestore: now !== null,
      };
    }).pipe((read) => copyLock.withLock(input.threadId, read));
  });

  const whileRestorable: CadMirror["Service"]["whileRestorable"] = Effect.fn(
    "CadMirror.whileRestorable",
  )(function* <A, E, R>(input: CadReadMilestoneInput, save: Effect.Effect<A, E, R>) {
    return yield* Effect.gen(function* () {
      const found = yield* findMilestone(input);
      const copy = yield* open(input.threadId);
      return copy !== null && Milestones.isOfBase(found, baseOf(copy)) ? yield* save : null;
    }).pipe((run) => copyLock.withLock(input.threadId, run));
  });

  const readMilestone: CadMirror["Service"]["readMilestone"] = (input) =>
    milestoneDraft(input).pipe(
      Effect.map(({ draft: { baseFeatures, workingFeatures, variableChanges, partLooks } }) => ({
        baseFeatures,
        workingFeatures,
        variableChanges,
        ...(partLooks && { partLooks }),
      })),
      // Milestones outlive a damaged copy.
      Effect.catch(() =>
        copyLock.withLock(input.threadId, findMilestone(input)).pipe(
          Effect.map(({ draft, variables }) => ({
            ...draft,
            variableChanges: variables?.changes ?? [],
          })),
        ),
      ),
    );

  const restoreMilestone: CadMirror["Service"]["restoreMilestone"] = Effect.fn(
    "CadMirror.restoreMilestone",
  )(function* ({ threadId, milestoneId, revision }) {
    const saved = yield* Effect.gen(function* () {
      const copy = yield* openExisting(threadId);
      yield* requireRevision(copy, revision);
      const found = yield* findMilestone({ threadId, milestoneId });
      const request = copy.requests.find((one) => stateOf(one) === milestoneId);
      // Left from an edit that was never saved.
      if (request !== undefined && request.before !== found.milestone.draftRevision)
        return yield* refuse("unknown-milestone");
      if (!Milestones.isOfBase(found, baseOf(copy)))
        return yield* refuse("milestone-of-older-base");
      const all = yield* kept
        .list(copies.milestonesDirectory(threadId), baseOf(copy))
        .pipe(Effect.catch(milestonesFailed));
      const present = contentIdOf(
        copy.baseFeatures,
        copy.workingFeatures,
        copy.variableChanges,
        looksOf(copy),
      );
      // The draft was made on the milestone's base. What that did not know, or only this one does not,
      // may be someone else's by the time it is known.
      const [unknownThen, unknownNow] = [found.draft, copy].map(({ baseFeatures }) =>
        referencesWithoutIds(baseFeatures),
      ) as [References, References];
      const isSameVersion =
        found.milestone.source?.microversionId === copy.manifest?.source.microversionId;
      const unseenReferences = joinReferences([
        copy.manifest?.unseenReferences,
        found.unseenReferences,
        isSameVersion ? {} : unknownThen,
        joinReferences([unknownNow], unknownThen),
      ]);
      const contentOf = (stored: Milestones.StoredMilestone) => {
        const { workingFeatures, variableChanges, partLooks } = Milestones.draftOn(
          stored,
          baseOf(copy),
        );
        return contentIdOf(copy.baseFeatures, workingFeatures, variableChanges, partLooks);
      };
      const inDraft = LocalCopies.requestsIn(copy);
      let keptIn: CadMilestoneId | null = null;
      for (const { milestone, contentId } of all) {
        if (keptIn !== null || contentId !== present) continue;
        // Read again: the list can be older than some damage to the file.
        const stored = yield* kept
          .read(copies.milestonesDirectory(threadId), milestone.milestoneId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          stored !== null &&
          Milestones.isOfBase(stored, baseOf(copy)) &&
          contentOf(stored) === present &&
          // The same shape can be another message's work, and coming back to it has to say whose it is. One
          // from before Weaver noted that cannot.
          stored.requests !== undefined &&
          sameJson(stored.requests.toSorted(), inDraft.toSorted())
        )
          keptIn = milestone.milestoneId;
      }
      keptIn ??= (yield* keep(threadId, copy, null, "user")).milestoneId;
      const target = Milestones.draftOn(found, baseOf(copy));
      const wanted = contentOf(found);
      /** A milestone from before Weaver noted it says nothing, but the version may still be known. */
      const held =
        found.requests ??
        copy.history.find((version) => version.contentId === wanted)?.requests ??
        [];
      return yield* copies.save(
        threadId,
        copy,
        {
          ...copy,
          manifest: copy.manifest && { ...copy.manifest, ...noted(unseenReferences) },
          ...target,
        },
        {
          author: "user",
          history: "continue",
          ...(wanted !== present && {
            wentBack: { to: milestoneId, requests: held, keptIn },
          }),
        },
      );
    }).pipe(
      (restore) => copyLock.withLock(threadId, restore),
      // Also when the draft could not be saved, because the present may have been kept by then.
      Effect.ensuring(announce(threadId)),
    );
    return { revision: saved };
  });

  const readMilestones = Effect.fn("CadMirror.readMilestones")(function* (threadId: ThreadId) {
    const all = yield* Effect.gen(function* () {
      // Milestones outlive a damaged copy.
      const copy = yield* open(threadId).pipe(Effect.orElseSucceed(() => null));
      return yield* kept
        .list(copies.milestonesDirectory(threadId), copy && baseOf(copy))
        .pipe(Effect.catch(milestonesFailed));
    }).pipe((read) => copyLock.withLock(threadId, read));
    return all.map(({ milestone }) => milestone);
  });

  const readRequests = Effect.fn("CadMirror.readRequests")(
    function* (threadId: ThreadId) {
      const copy = yield* open(threadId).pipe(Effect.orElseSucceed(() => null));
      if (copy === null || copy.requests.length === 0) return [];
      const states = yield* kept.list(copies.requestsDirectory(threadId), baseOf(copy));
      const byId = new Map(states.map(({ milestone }) => [milestone.milestoneId, milestone]));
      const inDraft = new Set(LocalCopies.requestsIn(copy));
      // Any other can be built when somebody asks for it.
      const shapes = states.every(({ milestone }) => milestone.canRestore)
        ? null
        : yield* models.keptMilestones(threadId).pipe(Effect.orElseSucceed(() => null));
      return copy.requests.flatMap((request): Array<CadRequestState> => {
        const { id, messageId, changes, keptIn } = request;
        const before = byId.get(stateOf(request));
        // Nothing came of it, or its state could not be kept, or was too long ago.
        if (changes === 0 || before === undefined || before.draftRevision !== request.before)
          return [];
        // Of a part that was started here and made way for this one.
        if (before.source === null && !LocalCopies.isForPart(request, copy)) return [];
        const isInDraft = inDraft.has(id);
        return [
          {
            messageId,
            before,
            changes,
            isInDraft,
            keptIn: isInDraft ? null : (keptIn ?? null),
            ...(shapes !== null &&
              !before.canRestore &&
              !shapes.has(before.milestoneId) && { hasNoShape: true }),
          },
        ];
      });
    },
    Effect.catch(milestonesFailed),
    (read, threadId) => copyLock.withLock(threadId, read),
  );

  const wentBackTo: CadMirror["Service"]["wentBackTo"] = Effect.fn("CadMirror.wentBackTo")(
    function* ({ threadId }) {
      const copy = yield* open(threadId);
      if (!copy?.wentBack) return null;
      const { revision } = copy;
      const { to, keptIn } = copy.wentBack;
      const { milestone: present } = yield* findMilestone({ threadId, milestoneId: keptIn });
      const request = copy.requests.find((one) => stateOf(one) === to);
      if (request !== undefined)
        return {
          _tag: "message" as const,
          text: yield* asked.textOf(threadId, request.messageId),
          present,
          revision,
        };
      const { milestone } = yield* findMilestone({ threadId, milestoneId: to });
      return { _tag: "milestone" as const, milestone, present, revision };
    },
    (read, { threadId }) => copyLock.withLock(threadId, read),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read where the CAD draft went back to.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /** What `read` gives now, then again after every change. */
  const following = <A>(
    threadId: ThreadId,
    read: (threadId: ThreadId) => Effect.Effect<A, CadLocalError>,
  ) =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (announced) =>
        Stream.make(threadId).pipe(
          Stream.concat(
            Stream.fromSubscription(announced).pipe(
              Stream.filter((one) => one === threadId),
              Stream.debounce("50 millis"),
            ),
          ),
          Stream.mapEffect(read),
          Stream.changesWith<A>(sameJson),
        ),
      ),
    );
  const milestones: CadMirror["Service"]["milestones"] = ({ threadId }) =>
    following(threadId, readMilestones);
  const requests: CadMirror["Service"]["requests"] = ({ threadId }) =>
    following(threadId, readRequests);

  const sketchText: CadMirror["Service"]["sketchText"] = Effect.fn("CadMirror.sketchText")(
    function* ({ threadId, source, selected }) {
      if (source) return yield* copies.sketchTextPath(threadId, source);
      const reading = readingText.get(threadId);
      if (reading !== undefined) yield* Fiber.await(reading);
      if (selected) return yield* copies.sketchTextPath(threadId, selected);
      const { manifest } = yield* copyLock.withLock(threadId, openExisting(threadId));
      // A part started here has no sketches that Onshape listed.
      if (manifest === null) return null;
      return yield* copies.sketchTextPath(threadId, manifest.source);
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not find what the CAD sketches refer to.", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );

  return CadMirror.of({
    preparePicks,
    preparedUsers: Effect.fn("CadMirror.preparedUsers")(function* (source, accountId, tables) {
      const users = new Set<OnshapeElementId>();
      // Only completed reads. A different tab can still be loading.
      for (const [pick, answer] of yield* Cache.entries(ahead)) {
        if (
          !answer.unambiguous ||
          pick.accountId !== accountId ||
          pick.documentId !== source.documentId ||
          pick.workspaceId !== source.workspaceId ||
          pick.microversionId !== source.microversionId
        )
          continue;
        const used = new Set(answer.tables.map(changeableStudioOf));
        if ([...tables].every((id) => used.has(id))) users.add(pick.elementId);
      }
      return users;
    }),
    hasPart: Effect.fn("CadMirror.hasPart")(({ threadId }) =>
      Effect.map(copies.sizeOf(threadId), (bytes) => bytes !== null),
    ),
    hasSmallPart: Effect.fn("CadMirror.hasSmallPart")(({ threadId }) =>
      Effect.map(copies.sizeOf(threadId), (bytes) => bytes !== null && bytes <= MAX_SMALL_BYTES),
    ),
    noteMerge,
    saveMilestone,
    readMilestone,
    milestoneDraft,
    whileRestorable,
    restoreMilestone,
    milestones,
    requests,
    wentBackTo,
    sketchText,
    importPartStudio,
    startPart,
    setTarget,
    sync,
    learnTabVersion,
    resumeShape,
    committedEdits,
    committedSizes,
    isCurrentSize: Effect.fn("CadMirror.isCurrentSize")((threadId, draft) =>
      copyLock.withLock(threadId, copies.isCurrentSize(threadId, draft)),
    ),
    readDraft,
    sizesBeforeSend,
    readDocument,
    updateDraft,
    inSteps,
    settled,
    isDrawingCurrent,
    readHistory,
    readDraftVersion,
    status,
  });
});

export const layer = Layer.effect(CadMirror, make).pipe(Layer.provide(geometryCalls));
