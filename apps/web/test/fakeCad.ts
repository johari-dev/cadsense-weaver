// The server's CAD side for panel scenarios: it answers the real RPCs from one state a test sets,
// and records every call that would reach Onshape.
import type { EnvironmentRpcInput } from "@t3tools/client-runtime/rpc";
import {
  CAD_WS_METHODS,
  type CadApplyInput,
  type CadAssembly,
  type CadAssemblyStatus,
  type CadBatch,
  CadBatchId,
  type CadBatchInput,
  type CadDiscardInput,
  type CadMergeInput,
  type CadMilestone,
  CadMilestoneId,
  type CadReadMilestoneInput,
  type CadRestoreMilestoneInput,
  type CadSaveMilestoneInput,
  type CadBatchState,
  type CadBoughtAnswer,
  type CadBoughtPart,
  type CadDraft,
  type CadDrive,
  type CadDraftVersion,
  type CadError,
  type CadFeatureProblem,
  type CadImportInput,
  type CadLocalCopyStatus,
  type CadLocalError,
  type CadLocalFeature,
  type CadLocalRebuild,
  type CadLocalResult,
  CadNotAvailableError,
  type CadLink,
  type CadOpenAssemblyInput,
  type CadCancelAssemblyInput,
  type CadReadLinkInput,
  type CadOperation,
  CadPlacedId,
  type CadPlacedPart,
  type CadPlacing,
  type CadPlacingEdit,
  type CadReadDraftVersionInput,
  CadRequestError,
  type CadSetTargetInput,
  type CadStartPartInput,
  type CadSyncInput,
  type CadThreadInput,
  type CadUpdateDraftInput,
  OnshapeDocumentId,
  OnshapeElementId,
  type OnshapeFeature,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  type OnshapeSession,
  OnshapeUserId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  type CadRequestState,
  type ThreadId,
} from "@t3tools/contracts";
import { holdTargetOf } from "@t3tools/shared/cadHoldTarget";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { applyOperations, draftOperations } from "../src/cad/edit/cadFeatures";
import { answerRpc } from "./fakeEnvironment";

const id = (digit: string) => digit.repeat(24);
export const SYNCED = OnshapeMicroversionId.make(id("a"));
export const MOVED = OnshapeMicroversionId.make(id("b"));

const source = {
  documentId: OnshapeDocumentId.make(id("1")),
  workspaceId: OnshapeWorkspaceId.make(id("2")),
  elementId: OnshapeElementId.make(id("3")),
  microversionId: SYNCED,
};

export const feature = (
  featureId: string,
  featureType: string,
  name: string,
  sizes: Record<string, string> = {},
): OnshapeFeature => ({
  featureId: OnshapeFeatureId.make(featureId),
  featureType,
  name,
  parameters: Object.entries(sizes).map(([parameterId, expression]) => ({
    btType: "BTMParameterQuantity-147",
    parameterId,
    expression,
  })),
});

const BASE = [
  feature("outline", "newSketch", "Plate outline"),
  feature("plate", "extrude", "Plate", { depth: "0.1875 in" }),
  feature("bore", "hole", "Bearing bore", { holeDiameterV3: "1.125 in" }),
  feature("bolts", "hole", "Bolt holes", { holeDiameterV3: "0.191 in" }),
  feature("lead-in", "fillet", "Bore lead-in", { radius: "0.020 in" }),
];

/** Two edits by the user and one by an agent. Nothing in a draft tells them apart. */
export const CHANGES: ReadonlyArray<CadOperation> = [
  { _tag: "update-feature", feature: feature("plate", "extrude", "Plate", { depth: "0.250 in" }) },
  {
    _tag: "update-feature",
    feature: feature("bore", "hole", "Bearing bore", { holeDiameterV3: "1.250 in" }),
  },
  {
    _tag: "add-feature",
    feature: feature("hole-4", "hole", "Hole 4", { holeDiameterV3: "0.191 in" }),
    afterFeatureId: OnshapeFeatureId.make("bolts"),
  },
];

export const draftOf = (
  operations: ReadonlyArray<CadOperation>,
  revision: number,
  microversionId = SYNCED,
): CadDraft => ({
  manifest: {
    formatVersion: 1,
    name: "Gearbox plate",
    source: { ...source, microversionId },
    accountId: OnshapeUserId.make(id("4")),
    apiVersion: "v17",
    serializationVersion: "1.2.26",
    libraryVersion: 0,
    featureStatuses: {},
    syncedAt: "2026-03-17T19:12:28.000Z",
  },
  baseFeatures: BASE,
  workingFeatures: BASE,
  variableTables: [],
  variableStudios: [],
  variableChanges: [],
  revision,
  operations,
  historySince: 1,
  workingFilesProblem: null,
});

/** The microversion of the branch that passed its check. */
export const BRANCH_CHECKED = OnshapeMicroversionId.make(id("6"));

export const batchOf = (
  state: CadBatchState,
  fields: Partial<Omit<CadBatch, "state">> = {},
): CadBatch => ({
  batchId: CadBatchId.make("batch-1"),
  plan: { source, draftRevision: 3, operations: CHANGES },
  state,
  branchWorkspaceId: OnshapeWorkspaceId.make(id("5")),
  checkedAgainst: SYNCED,
  checkedBranch: BRANCH_CHECKED,
  replacedBranchIds: [],
  featureIds: {},
  createdAt: "2026-03-17T19:12:28.000Z",
  ...fields,
});

export const problem = (fields: Partial<CadFeatureProblem> = {}): CadFeatureProblem => ({
  featureId: OnshapeFeatureId.make("lead-in"),
  name: "Bore lead-in",
  featureType: "fillet",
  status: "ERROR",
  reason: "The edge this fillet used no longer exists.",
  parameterId: "entities",
  operationIndex: null,
  brokenBefore: false,
  ...fields,
});

/** A finished rebuild on this computer. Name a feature to have it stop there. */
export const rebuiltHere = (
  draftRevision: number,
  stopsAt: string | null = null,
  fields: Partial<CadLocalResult> = {},
): CadLocalResult => {
  const features = applyOperations(BASE, CHANGES);
  const end = features.findIndex(({ featureId }) => featureId === stopsAt);
  const isMissing = (index: number) => end !== -1 && index >= end;
  const changed = new Set<string>(
    CHANGES.flatMap((change) => ("feature" in change ? [change.feature.featureId] : [])),
  );
  return {
    draftRevision,
    features: features.map(({ featureId }, index): CadLocalFeature => ({
      featureId,
      status: isMissing(index) ? "NOT_BUILT" : "OK",
      message: null,
      parameterId: null,
    })),
    stop:
      stopsAt === null
        ? null
        : {
            featureId: OnshapeFeatureId.make(stopsAt),
            reason: "not-supported",
            message: "An input of type ParameterReferencePartStudio is not supported locally yet.",
            unbuildable: features.find(({ featureId }) => featureId === stopsAt)?.name ?? stopsAt,
          },
    leftOut: features.flatMap(({ featureId, name }, index) =>
      isMissing(index) && changed.has(featureId)
        ? [{ featureId, name, change: featureId === "hole-4" ? "added" : "edited" } as const]
        : [],
    ),
    modelId: `shape-${draftRevision}-${stopsAt ?? "whole"}`,
    ...fields,
  };
};

const versionOf = (draft: CadDraft, undoTo: number | null): CadDraftVersion => ({
  revision: draft.revision,
  author: "user",
  savedAt: draft.manifest?.syncedAt ?? "2026-03-17T19:12:28.000Z",
  contentId: `content-${draft.revision}`,
  undoTo,
  redoTo: null,
  workingFeatures: draft.workingFeatures,
  variableChanges: draft.variableChanges,
});

type SavedMilestone = CadMilestone & Pick<CadDraft, "workingFeatures">;

/** A draft someone kept, by default one with only the first change. */
export const milestoneOf = (
  name: string | null,
  draftRevision: number,
  fields: Partial<SavedMilestone> = {},
): SavedMilestone => ({
  milestoneId: CadMilestoneId.make(`milestone-${draftRevision}`),
  name,
  author: "agent",
  savedAt: "2026-03-17T19:12:28.000Z",
  draftRevision,
  source,
  partStudio: "Gearbox plate",
  featureCount: BASE.length,
  canRestore: true,
  workingFeatures: applyOperations(BASE, CHANGES.slice(0, 1)),
  ...fields,
});

export interface CadWorld {
  /** The only thread that has the part and the robot. Null when every one has them. */
  readonly onlyIn: ThreadId | null;
  /** Nobody hears of parts and robots, as on a slow connection. */
  readonly isSilent: boolean;
  readonly session: OnshapeSession;
  readonly draft: CadDraft | null;
  /** When an agent last changed the draft. */
  readonly draftEditedAt: string | null;
  readonly syncing: boolean;
  readonly readingShapeOnly?: boolean;
  readonly drive: CadDrive.Panel | null;
  readonly batch: CadBatch | null;
  /** What this computer made of the draft. Null on a server that cannot rebuild one. */
  readonly rebuild: CadLocalRebuild | null;
  /** The assembly can arrive before the first rebuild subscription answer. */
  readonly waitingForRebuild?: boolean;
  /** Null when the server cannot read them. */
  readonly milestones: ReadonlyArray<SavedMilestone> | null;
  /** The messages that changed the draft, with the draft from before each. */
  readonly requests: ReadonlyArray<
    Omit<CadRequestState, "before"> & { readonly before: SavedMilestone }
  >;
  /** What this computer makes of each milestone, by its id. One that is not here takes forever. */
  readonly milestoneShapes: Readonly<Record<string, CadLocalResult | CadLocalError>>;
  readonly shapeStoredAt: string | null;
  readonly shapeModelId?: string;
  readonly partsWithoutShape: number;
  readonly isOlderThanRobot: boolean;
  /** The robot, and what it is made of. A list of an older revision than the status is given out only later. */
  readonly assembly: {
    readonly status: CadAssemblyStatus;
    readonly thumbnail?: string;
    /** Null when they cannot be read. */
    readonly pieces: { readonly revision: number; readonly assembly: CadAssembly } | null;
  } | null;
  /** The parts that were put on the robot here. */
  readonly placing: CadPlacing | null;
  /** What the user has loaded from links. Null on a server where nothing can be placed. */
  readonly bought: ReadonlyArray<CadBoughtPart> | null;
  /** The list of them cannot be read, or not any more. */
  readonly isPlacingUnreadable: boolean;
  /**
   * The thread whose last send cannot be read. Only that one: the app still listens for the threads of earlier
   * tests, and an error would end that for good.
   */
  readonly batchUnreadableIn: ThreadId | null;
}

interface PlacingEdits {
  readonly edits: ReadonlyArray<CadPlacingEdit>;
}

interface LoadBought extends CadThreadInput {
  readonly url: string;
  readonly partId?: string;
}
export const LOADED: CadBoughtPart = {
  source: {
    documentId: OnshapeDocumentId.make(id("7")),
    elementId: OnshapeElementId.make(id("6")),
    microversionId: OnshapeMicroversionId.make(id("8")),
    versionId: OnshapeVersionId.make(id("5")),
    configuration: "default",
  },
  partId: "J0",
  name: "Gear 20T",
  tab: "Gears",
  version: "V4",
};

type OnshapeWork =
  | { readonly method: "loadBoughtPart"; readonly input: LoadBought }
  | { readonly method: "openAssembly"; readonly input: CadOpenAssemblyInput }
  | { readonly method: "syncAssembly"; readonly input: CadThreadInput }
  | { readonly method: "cancelAssembly"; readonly input: CadCancelAssemblyInput }
  | { readonly method: "import"; readonly input: CadImportInput }
  | { readonly method: "startPart"; readonly input: CadStartPartInput }
  | { readonly method: "stopSend"; readonly input: CadBatchInput }
  | { readonly method: "setTarget"; readonly input: CadSetTargetInput }
  | { readonly method: "sync"; readonly input: CadSyncInput }
  | { readonly method: "apply"; readonly input: CadApplyInput }
  | { readonly method: "merge"; readonly input: CadMergeInput }
  | { readonly method: "checkMerge"; readonly input: CadBatchInput }
  | { readonly method: "discard"; readonly input: CadDiscardInput };

const isIn = (threadId: ThreadId, { onlyIn }: CadWorld) => onlyIn === null || onlyIn === threadId;

const statusOf = ({
  draft,
  draftEditedAt,
  syncing,
  readingShapeOnly,
  shapeStoredAt,
  shapeModelId,
  partsWithoutShape,
  isOlderThanRobot,
}: CadWorld): CadLocalCopyStatus => ({
  copy: draft && {
    onshape: draft.manifest && {
      name: draft.manifest.name,
      source: draft.manifest.source,
      syncedAt: draft.manifest.syncedAt,
      canMove: draft.baseFeatures.length === 0,
    },
    draftRevision: draft.revision,
    operationCount: draft.operations.length + draft.variableChanges.length,
    ...(draftEditedAt !== null && { agentEditedAt: draftEditedAt }),
    workingFilesProblem: draft.workingFilesProblem,
    faceMakersKnown: true,
    ...(draft.variableStudios.some((table) => table.usedBy !== undefined) && {
      tableUsersKnown: true as const,
    }),
    ...(readingShapeOnly && { readingShapeOnly }),
    shapeStoredAt,
    ...(shapeModelId && { shapeModelId }),
    partsWithoutShape,
    ...(isOlderThanRobot && { isOlderThanRobot }),
  },
  syncing,
});

const EMPTY: CadWorld = {
  onlyIn: null,
  isSilent: false,
  session: { _tag: "signed-in", accountId: OnshapeUserId.make(id("4")), name: "Test user" },
  draft: null,
  draftEditedAt: null,
  syncing: false,
  drive: null,
  batch: null,
  rebuild: null,
  milestones: [],
  requests: [],
  milestoneShapes: {},
  shapeStoredAt: "2026-03-17T19:12:28.000Z",
  partsWithoutShape: 0,
  isOlderThanRobot: false,
  assembly: null,
  placing: null,
  bought: null,
  isPlacingUnreadable: false,
  batchUnreadableIn: null,
};
// Shared by all scenarios: the app keeps a subscription for minutes after its last reader.
const world = Effect.runSync(SubscriptionRef.make(EMPTY));

export function installFakeCad(initial: Partial<CadWorld> = {}) {
  Effect.runSync(SubscriptionRef.set(world, { ...EMPTY, ...initial }));
  const calls: OnshapeWork[] = [];
  const preloads: Array<{ readonly url?: string }> = [];
  let previewSubscriptions = 0;
  const reviews: Array<EnvironmentRpcInput<typeof CAD_WS_METHODS.reviewDrive>> = [];
  let refusal: CadError | CadLocalError | null = null;
  let losesAnswers = false;
  let refusesSaves = false;
  let savesAnswered: Promise<void> | null = null;
  let refusesPlacing = false;
  let refusesForget = false;
  let placingEdits = 0;
  let placingAnswers = Promise.resolve();
  let draftAnswers = Promise.resolve();
  let importAnswers = Promise.resolve();
  let mergeAnswers = Promise.resolve();
  let targetAnswers = Promise.resolve();
  let applyAnswers = Promise.resolve();
  let versionAnswers = Promise.resolve();
  const importsLeft: Array<string> = [];
  /** What the saves made here left, oldest first. Undo goes back one, and there is no redo. */
  const versions: CadDraftVersion[] = [];
  const pick = <A>(select: (state: CadWorld) => A) =>
    SubscriptionRef.changes(world).pipe(
      Stream.filter(({ isSilent }) => !isSilent),
      Stream.map(select),
      Stream.changes,
    );
  const work = <A>(call: OnshapeWork, answer: Effect.Effect<A>) =>
    Effect.suspend((): Effect.Effect<A, CadError | CadLocalError> => {
      calls.push(call);
      if (refusal !== null) return Effect.fail(refusal);
      return losesAnswers ? Effect.andThen(answer, Effect.never) : answer;
    });
  // A click on a batch that is not there would be the panel's mistake.
  const currentBatch = Effect.suspend(() => {
    const { batch } = SubscriptionRef.getUnsafe(world);
    return batch === null ? Effect.die("no batch") : Effect.succeed(batch);
  });
  /** After a moment, as from a real server: a button must keep the focus until the answer. */
  const draftAt = (revision: number) =>
    Effect.suspend(() => {
      const { draft } = SubscriptionRef.getUnsafe(world);
      return draft?.revision === revision && !refusesSaves
        ? Effect.succeed(draft)
        : Effect.fail(new CadRequestError({ reason: "draft-changed" }));
    }).pipe(Effect.delay("100 millis"));
  const findMilestone = (milestoneId: CadMilestoneId) =>
    Effect.suspend(() => {
      const { milestones, requests } = SubscriptionRef.getUnsafe(world);
      const found = [...(milestones ?? []), ...requests.map(({ before }) => before)].find(
        (one) => one.milestoneId === milestoneId,
      );
      return found
        ? Effect.succeed(found)
        : Effect.fail(new CadRequestError({ reason: "unknown-milestone" }));
    });
  const keepMilestone = (saved: SavedMilestone) =>
    SubscriptionRef.update(world, (state) => ({
      ...state,
      milestones: [...(state.milestones ?? []), saved],
    }));
  /** What undo and redo of placed parts lead to, the next step last. */
  const placedBefore: Array<CadPlacing["parts"]> = [];
  const placedAfter: Array<CadPlacing["parts"]> = [];
  /** As the server does it, for a part that can hold one. */
  const heldTo = ({ hold: _, ...loose }: CadPlacedPart, to: string | null): CadPlacedPart => {
    const assembly = SubscriptionRef.getUnsafe(world).assembly?.pieces?.assembly;
    const hold = to === null || !assembly ? null : holdTargetOf(assembly, to);
    return hold === null || typeof hold === "string" ? loose : { ...loose, hold };
  };
  const changePlacing = (
    on: CadPlacing["on"],
    revision: number,
    change: (parts: CadPlacing["parts"]) => CadPlacing["parts"],
    /** Where a step back or forth leaves the list. A new edit goes before all else. */
    steps: typeof placedBefore | null = null,
  ) =>
    Effect.suspend(() => {
      const { placing } = SubscriptionRef.getUnsafe(world);
      const isRefused = refusesPlacing;
      refusesPlacing = false;
      if (isRefused || placing?.revision !== revision || placing.on.elementId !== on.elementId)
        return Effect.fail(new CadRequestError({ reason: "places-changed" }));
      placingEdits += 1;
      (steps ?? placedBefore).push(placing.parts);
      if (steps === null) placedAfter.length = 0;
      const parts = change(placing.parts);
      const next = {
        ...placing,
        movedTooLate: steps === null ? change(placing.movedTooLate) : placing.movedTooLate,
        revision: revision + 1,
        parts,
        canUndo: placedBefore.length > 0,
        canRedo: placedAfter.length > 0,
      };
      const answers = placingAnswers;
      return Effect.promise(() => answers).pipe(
        Effect.andThen(SubscriptionRef.update(world, (state) => ({ ...state, placing: next }))),
        Effect.as(next),
      );
    });
  const milestonesBuilding: string[] = [];
  const milestonesLeft: string[] = [];
  const answers = [
    answerRpc(CAD_WS_METHODS.subscribeSession, () => pick(({ session }) => session)),
    answerRpc(CAD_WS_METHODS.subscribeLocalCopy, ({ threadId }: CadThreadInput) =>
      pick((state) => (isIn(threadId, state) ? statusOf(state) : { copy: null, syncing: false })),
    ),
    answerRpc(CAD_WS_METHODS.subscribeAssembly, ({ threadId }: CadThreadInput) =>
      pick((state) => (isIn(threadId, state) ? (state.assembly?.status ?? null) : null)),
    ),
    answerRpc(CAD_WS_METHODS.readAssemblyThumbnail, ({ revision }: { revision: number }) =>
      Effect.sync(() => {
        const { assembly } = SubscriptionRef.getUnsafe(world);
        return assembly?.status.revision === revision ? (assembly.thumbnail ?? null) : null;
      }),
    ),
    answerRpc(CAD_WS_METHODS.readAssembly, () =>
      // Late, as long as the list a test gives is older than the status.
      pick(({ assembly }) => assembly).pipe(
        Stream.filter((one) => !one?.pieces || one.pieces.revision >= one.status.revision),
        Stream.runHead,
        Effect.flatMap((found) => {
          const assembly = Option.getOrNull(found);
          return assembly === null
            ? Effect.fail(new CadRequestError({ reason: "no-assembly" }))
            : assembly.pieces === null
              ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
              : Effect.succeed(assembly.pieces);
        }),
      ),
    ),
    answerRpc(CAD_WS_METHODS.preloadAssembly, (input: { readonly url?: string }) =>
      Effect.sync(() => {
        preloads.push(input);
      }),
    ),
    answerRpc(CAD_WS_METHODS.readLink, ({ url }: CadReadLinkInput) =>
      Effect.suspend((): Effect.Effect<CadLink, CadRequestError> => {
        if (url.includes("/private"))
          return Effect.fail(new CadRequestError({ reason: "no-access" }));
        const about = { name: "Practice robot", isViewOnly: false };
        if (url.includes("/v/"))
          return Effect.succeed({
            _tag: "version",
            mainUrl: url.replace("/v/", "/w/"),
            name: about.name,
          });
        return url.endsWith("/whole")
          ? Effect.succeed({ _tag: "document", ...about, tabs: [] })
          : Effect.succeed({ _tag: "tab", ...about, url, hasConfiguration: false });
      }),
    ),
    answerRpc(CAD_WS_METHODS.openAssembly, (input: CadOpenAssemblyInput) =>
      input.url.includes("/robot")
        ? work({ method: "openAssembly", input }, Effect.void)
        : Effect.fail(new CadRequestError({ reason: "not-an-assembly" })),
    ),
    answerRpc(CAD_WS_METHODS.syncAssembly, (input: CadThreadInput) =>
      work({ method: "syncAssembly", input }, Effect.void),
    ),
    answerRpc(CAD_WS_METHODS.cancelAssembly, (input: CadCancelAssemblyInput) =>
      work({ method: "cancelAssembly", input }, Effect.void),
    ),
    answerRpc(
      CAD_WS_METHODS.subscribeDrive,
      ({ threadId, drawing }: CadThreadInput & { drawing: CadDrive.Drawing }) =>
        pick((state) =>
          isIn(threadId, state) &&
          state.assembly?.status.robot?.modelId === drawing.modelId &&
          state.placing?.revision === drawing.placingRevision
            ? state.drive
            : null,
        ),
    ),
    answerRpc(
      CAD_WS_METHODS.reviewDrive,
      (input: EnvironmentRpcInput<typeof CAD_WS_METHODS.reviewDrive>) =>
        Effect.sync(() => {
          reviews.push(input);
        }),
    ),
    answerRpc(CAD_WS_METHODS.subscribePlacing, () =>
      pick((state) => state).pipe(
        Stream.mapEffect(({ placing, isPlacingUnreadable }) =>
          isPlacingUnreadable
            ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
            : Effect.succeed(placing),
        ),
        Stream.changes,
      ),
    ),
    answerRpc(
      CAD_WS_METHODS.updatePlacing,
      ({ on, revision, edits }: Pick<CadPlacing, "on" | "revision"> & PlacingEdits) =>
        changePlacing(on, revision, (parts) =>
          edits.reduce(
            (now, edit) =>
              edit._tag === "take-back"
                ? now.filter(({ placedId }) => placedId !== edit.placedId)
                : edit._tag === "move"
                  ? now.map((one) =>
                      one.placedId === edit.placedId ? { ...one, place: edit.place } : one,
                    )
                  : edit._tag === "hold"
                    ? now.map((one) =>
                        one.placedId === edit.placedId ? heldTo(one, edit.to) : one,
                      )
                    : now.concat({
                        placedId: CadPlacedId.make(`placed-${now.length + 1}`),
                        part: edit.part,
                        name: edit.name,
                        place: edit.place,
                        placedBy: "user",
                      }),
            parts,
          ),
        ),
    ),
    answerRpc(
      CAD_WS_METHODS.stepPlacing,
      ({ on, revision, step }: Pick<CadPlacing, "on" | "revision"> & { step: "undo" | "redo" }) => {
        const [from, to] =
          step === "undo" ? [placedBefore, placedAfter] : [placedAfter, placedBefore];
        const next = from.pop();
        if (next === undefined) return Effect.die("Nothing to step to.");
        return changePlacing(on, revision, () => next, to);
      },
    ),
    answerRpc(CAD_WS_METHODS.subscribeBoughtParts, () =>
      Stream.unwrap(
        Effect.map(SubscriptionRef.get(world), ({ bought }) =>
          bought === null
            ? Stream.fail(new CadNotAvailableError())
            : pick((state) => state.bought ?? []),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.loadBoughtPart, (input: LoadBought) =>
      work(
        { method: "loadBoughtPart", input },
        Effect.suspend((): Effect.Effect<CadBoughtAnswer> => {
          const { bought } = SubscriptionRef.getUnsafe(world);
          const parts = ["Gear 20T", "Gear 40T"].map((name, at) => ({ partId: `J${at}`, name }));
          const wanted = input.url.includes("/several") ? parts : parts.slice(0, 1);
          const [part, ...others] = wanted.filter(({ partId }) =>
            input.partId === undefined ? true : partId === input.partId,
          );
          if (others.length > 0)
            return Effect.succeed({
              _tag: "choose",
              url: `${input.url}/v4`,
              tab: "Gears",
              version: "V4",
              parts: wanted,
            });
          const loaded = { ...LOADED, ...part! };
          return SubscriptionRef.update(world, (state) => ({
            ...state,
            bought: [...(bought ?? []), loaded],
          })).pipe(Effect.as({ _tag: "loaded", part: loaded }));
        }),
      ),
    ),
    answerRpc(CAD_WS_METHODS.forgetBoughtPart, ({ partId }: Pick<CadBoughtPart, "partId">) =>
      Effect.suspend(() => {
        const isRefused = refusesForget;
        refusesForget = false;
        return isRefused
          ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
          : SubscriptionRef.update(world, (state) => ({
              ...state,
              bought: state.bought?.filter((one) => one.partId !== partId) ?? null,
            }));
      }),
    ),
    answerRpc(CAD_WS_METHODS.subscribeBatch, ({ threadId }: CadThreadInput) =>
      pick((state) => state).pipe(
        Stream.mapEffect(({ batch, batchUnreadableIn }) =>
          batchUnreadableIn === threadId
            ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
            : Effect.succeed(batch),
        ),
        Stream.changes,
      ),
    ),
    answerRpc(CAD_WS_METHODS.subscribeLocalRebuild, ({ preview }: { preview?: boolean }) =>
      // All tests share the world, and one without rebuilds must not end what another thread still follows.
      Stream.unwrap(
        Effect.map(SubscriptionRef.get(world), ({ rebuild }) =>
          rebuild === null
            ? Stream.fail(new CadNotAvailableError())
            : pick((state) => (state.waitingForRebuild ? null : state.rebuild)).pipe(
                Stream.filter((one) => one !== null),
                Stream.onStart(
                  Effect.sync(() => {
                    if (preview) previewSubscriptions++;
                  }),
                ),
                Stream.ensuring(
                  Effect.sync(() => {
                    if (preview) previewSubscriptions--;
                  }),
                ),
              ),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.readDraft, () =>
      Effect.promise(() => draftAnswers).pipe(
        Effect.map(() => SubscriptionRef.getUnsafe(world).draft),
      ),
    ),
    answerRpc(CAD_WS_METHODS.readHistory, () => Effect.sync(() => versions.toReversed())),
    answerRpc(CAD_WS_METHODS.readDraftVersion, ({ revision }: CadReadDraftVersionInput) =>
      Effect.promise(() => versionAnswers).pipe(
        Effect.map(() => versions.find((version) => version.revision === revision)),
        Effect.filterOrFail(
          (version) => version !== undefined,
          () => new CadRequestError({ reason: "unknown-version" }),
        ),
      ),
    ),
    answerRpc(
      CAD_WS_METHODS.updateDraft,
      ({ revision, operations, partLooks, variableChanges }: CadUpdateDraftInput) =>
        Effect.gen(function* () {
          const { draft } = yield* SubscriptionRef.get(world);
          if (draft?.revision !== revision || refusesSaves) {
            const until = savesAnswered;
            if (until !== null) yield* Effect.promise(() => until);
            return yield* new CadRequestError({ reason: "draft-changed" });
          }
          const workingFeatures = applyOperations(draft.workingFeatures, operations);
          // As the server, which drops a look whose feature is gone.
          const looks = partLooks?.filter(({ madeBy }) =>
            workingFeatures.some(({ featureId }) => featureId === madeBy),
          );
          const next: CadDraft = {
            ...draft,
            revision: revision + 1,
            workingFeatures,
            operations: draftOperations(draft.baseFeatures, workingFeatures),
            ...(looks && { partLooks: looks }),
            ...(variableChanges && { variableChanges }),
          };
          if (versions.length === 0) versions.push(versionOf(draft, null));
          versions.push(versionOf(next, revision));
          yield* SubscriptionRef.update(world, (state) => ({ ...state, draft: next }));
          const until = savesAnswered;
          if (until !== null) yield* Effect.promise(() => until);
          return { revision: next.revision };
        }),
    ),
    answerRpc(CAD_WS_METHODS.subscribeMilestones, ({ threadId }: CadThreadInput) =>
      pick((state) => (isIn(threadId, state) ? state.milestones : EMPTY.milestones)).pipe(
        Stream.mapEffect((milestones) =>
          milestones === null
            ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
            : Effect.succeed(milestones.map(({ workingFeatures: _, ...milestone }) => milestone)),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.subscribeRequests, () =>
      pick(({ requests }) => requests).pipe(
        Stream.map((requests) =>
          requests.map(({ before: { workingFeatures: _, ...before }, ...request }) => ({
            ...request,
            before,
          })),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.readMilestone, ({ milestoneId }: CadReadMilestoneInput) =>
      findMilestone(milestoneId).pipe(
        Effect.map(({ workingFeatures }) => ({ baseFeatures: BASE, workingFeatures })),
      ),
    ),
    answerRpc(CAD_WS_METHODS.rebuildMilestone, ({ milestoneId }: CadReadMilestoneInput) =>
      Effect.suspend((): Effect.Effect<CadLocalResult, CadLocalError> => {
        milestonesBuilding.push(milestoneId);
        return pick(({ milestoneShapes }) => milestoneShapes[milestoneId]).pipe(
          Stream.filter((shape) => shape !== undefined),
          Stream.runHead,
          Effect.flatMap((shape) =>
            shape._tag === "None"
              ? Effect.never
              : "features" in shape.value
                ? Effect.succeed(shape.value)
                : Effect.fail(shape.value),
          ),
        );
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            milestonesLeft.push(milestoneId);
          }),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.saveMilestone, ({ revision, name }: CadSaveMilestoneInput) =>
      Effect.gen(function* () {
        const { workingFeatures } = yield* draftAt(revision);
        const saved = milestoneOf(name, revision, { author: "user", workingFeatures });
        yield* keepMilestone(saved);
        const { workingFeatures: _, ...milestone } = saved;
        return milestone;
      }),
    ),
    answerRpc(
      CAD_WS_METHODS.restoreMilestone,
      ({ revision, milestoneId }: CadRestoreMilestoneInput) =>
        Effect.gen(function* () {
          const draft = yield* draftAt(revision);
          const { workingFeatures } = yield* findMilestone(milestoneId);
          yield* keepMilestone(
            milestoneOf(null, revision, { author: "user", workingFeatures: draft.workingFeatures }),
          );
          const next: CadDraft = {
            ...draft,
            revision: revision + 1,
            workingFeatures,
            operations: draftOperations(draft.baseFeatures, workingFeatures),
          };
          yield* SubscriptionRef.update(world, (state) => ({ ...state, draft: next }));
          return { revision: next.revision };
        }),
    ),
    answerRpc(CAD_WS_METHODS.importPartStudio, (input: CadImportInput) =>
      work(
        { method: "import", input },
        Effect.promise(() => importAnswers),
      ).pipe(Effect.onInterrupt(() => Effect.sync(() => void importsLeft.push(input.url)))),
    ),
    answerRpc(CAD_WS_METHODS.startPart, (input: CadStartPartInput) =>
      work({ method: "startPart", input }, Effect.void),
    ),
    answerRpc(CAD_WS_METHODS.setTarget, (input: CadSetTargetInput) =>
      work(
        { method: "setTarget", input },
        Effect.gen(function* () {
          yield* Effect.promise(() => targetAnswers);
          const revision = input.revision + 1;
          const { manifest } = draftOf([], revision);
          // Any link but this one is of another Part Studio.
          const elementId = input.url.endsWith("/e/3") ? source.elementId : id("9");
          const linked = {
            ...manifest!,
            source: { ...source, elementId: OnshapeElementId.make(elementId) },
          };
          yield* SubscriptionRef.update(world, (state) => {
            // With a robot open, the server takes only a link of the robot's own document.
            const { documentId, workspaceId } = state.assembly?.status.ref ?? source;
            const manifest = { ...linked, source: { ...linked.source, documentId, workspaceId } };
            return { ...state, draft: state.draft && { ...state.draft, revision, manifest } };
          });
          return { revision };
        }),
      ),
    ),
    answerRpc(CAD_WS_METHODS.sync, (input: CadSyncInput) =>
      work({ method: "sync", input }, Effect.void),
    ),
    answerRpc(CAD_WS_METHODS.apply, (input: CadApplyInput) =>
      work(
        { method: "apply", input },
        Effect.as(
          Effect.promise(() => applyAnswers),
          batchOf({ _tag: "applying", appliedOperations: 0 }),
        ),
      ),
    ),
    answerRpc(CAD_WS_METHODS.merge, (input: CadMergeInput) =>
      Effect.andThen(
        Effect.promise(() => mergeAnswers),
        work({ method: "merge", input }, currentBatch),
      ),
    ),
    answerRpc(CAD_WS_METHODS.checkMerge, (input: CadBatchInput) =>
      work({ method: "checkMerge", input }, currentBatch),
    ),
    answerRpc(CAD_WS_METHODS.stopSend, (input: CadBatchInput) =>
      work({ method: "stopSend", input }, currentBatch),
    ),
    answerRpc(CAD_WS_METHODS.discard, (input: CadDiscardInput) =>
      work(
        { method: "discard", input },
        Effect.gen(function* () {
          const batch = yield* currentBatch;
          const discarded: CadBatch = {
            ...batch,
            state: { _tag: "discarded", mayBeInMain: false },
            branchWorkspaceId: null,
            replacedBranchIds: [],
          };
          yield* SubscriptionRef.update(world, (state) => ({ ...state, batch: discarded }));
          return discarded;
        }),
      ),
    ),
  ];
  return {
    /** Everything the panel asked for beyond edits to the draft, oldest first. */
    calls,
    preloads,
    previewSubscriptions: () => previewSubscriptions,
    reviews,
    /** Milestones asked to be rebuilt, and those whose rebuild was given up. */
    milestonesBuilding,
    milestonesLeft,
    /** What the server has now. */
    now: () => SubscriptionRef.getUnsafe(world),
    set: (next: Partial<CadWorld>) =>
      Effect.runPromise(SubscriptionRef.update(world, (state) => ({ ...state, ...next }))),
    /** The draft as the server has it now. */
    draft: () => SubscriptionRef.getUnsafe(world).draft,
    /** Fails every later save, while on, as if someone else had just changed the draft. */
    refuseSaves: (on: boolean) => {
      refusesSaves = on;
    },
    /** Saves happen at once, and get their answers only once `until` is over. */
    answerSaves: (until: Promise<void> | null) => {
      savesAnswered = until;
    },
    /** Fails every later call to Onshape with this, until null. */
    /** Somebody else changes the placed parts just before the next edit of them. */
    placingEdits: () => placingEdits,
    /** Edits of the placed parts get their answers only once `until` is over. */
    /** The draft is on its way for so long, while the rest is there. */
    /** Earlier versions of the draft are on their way for so long. */
    holdVersions: (until: Promise<void>) => {
      versionAnswers = until;
    },
    holdApply: (until: Promise<void>) => {
      applyAnswers = until;
    },
    holdTarget: (until: Promise<void>) => {
      targetAnswers = until;
    },
    /** Merges are on their way for so long. */
    holdMerges: (until: Promise<void>) => {
      mergeAnswers = until;
    },
    /** Parts are on their way for so long. */
    holdImports: (until: Promise<void>) => {
      importAnswers = until;
    },
    /** The links of those that nobody waited for any more. */
    importsLeft,
    holdDrafts: (until: Promise<void>) => {
      draftAnswers = until;
    },
    answerPlacing: (until: Promise<void>) => {
      placingAnswers = until;
    },
    refuseNextForget: () => {
      refusesForget = true;
    },
    refuseNextPlacing: () => {
      refusesPlacing = true;
    },
    refuse: (error: CadError | null) => {
      refusal = error;
    },
    /** Does what is asked and never answers. Then drop the socket, as when a connection is lost. */
    loseAnswers: (on: boolean) => {
      losesAnswers = on;
    },
    [Symbol.dispose]: () => {
      for (const answer of answers) answer[Symbol.dispose]();
    },
  };
}
