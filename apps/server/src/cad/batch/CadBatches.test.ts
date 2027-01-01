// oxlint-disable effecttsgo/node-builtin-import -- reads the saved batch inside a synchronous write hook and saves the report after the last test.
/** Runs the real batch code against a stand-in Onshape. Every step it saw goes to `apps/server/.logs/cad-batches.md`. */
import { deletionPicks } from "../local/deleteParts.ts";
import { strip } from "../local/estimateFixture.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CadApplyInput,
  type CadAssemblyStatus,
  type CadAskReason,
  type CadManifest,
  type CadDraftPreview,
  type CadLocalResult,
  type CadBatch,
  CadBatchId,
  type CadBatchState,
  type CadDraft,
  type CadDraftVerdict,
  type CadPartLook,
  type CadPlaceablePart,
  CadPlacedId,
  type CadPlacedPart,
  CadRequestError,
  type CadShapeCheck,
  CadTargetNotEmptyError,
  OnshapeBlockedError,
  type OnshapeCall,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  type OnshapeSession,
  OnshapeSignedOutError,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeVersionId,
  OnshapeVersionMismatchError,
  type OnshapeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import { shownName } from "@t3tools/shared/cadNames";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { afterAll } from "vite-plus/test";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import { syntheticGlb, syntheticTessellation } from "../models/syntheticTessellation.ts";
import * as CadPartAndRobot from "../assembly/CadPartAndRobot.ts";
import * as CadPlacedSends from "../assembly/CadPlacedSends.ts";
import { rigidPlace } from "../assembly/rigidPlace.ts";
import { asInDraft, type DraftBody, type NewId } from "../assembly/draftBodies.ts";
import { readPieces } from "../assembly/readAssembly.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { afterSend, type CheckedMerge, sentForTab } from "../mirror/afterSend.ts";
import { rebaseExternal } from "../mirror/rebaseExternal.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as CadModels from "../models/CadModels.ts";
import { CanHold } from "../enabled.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadBatches from "./CadBatches.ts";
import { whyAsk } from "./whyAsk.ts";
import { referencesWithoutIds } from "./featureDiff.ts";
import { sameJson, withIdsFrom } from "../mirror/featureList.ts";
import type { Robot } from "./placing.ts";
import { sameFeatureJson } from "./sameFeatureJson.ts";
import recordedHolds from "../mates/fixtures/held-parts.json" with { type: "json" };
import recordedHole from "./fixtures/agent-hole.json" with { type: "json" };
import {
  isAdd,
  isAskWhy,
  isAssemblyRead,
  isHistoryRead,
  isHold,
  isInsert,
  isMatesRead,
  isSetLook,
  isTableRead,
  isTableWrite,
  type FakeCopy,
  type FakeRow,
  rowsAt,
  isBarMove,
  isCreateBranch,
  isDeleteBranch,
  isDeleteFeature,
  isListRead,
  isMerge,
  isShapeRead,
  isTabsRead,
  isUpdate,
  makeFakeOnshape,
  tableName,
  updateAnswer,
  valueOf,
  withParameter,
} from "./FakeOnshape.testkit.ts";

/** L loses work, M damages main, R misreports, U traps the user. Scenario titles name the ones they guard against. */
const FAILURES = {
  P7: "A new edit waits for obsolete geometry or feature reads, or interrupts a claimed Send.",
  P8: "A provisional picture, missing mesh or repeated event supplies a false verdict or withdraws the local drawing.",
  P6: "A quiet edit is never checked or typing opens more than one branch. A stale or unrelated failure reaches the next tool.",
  S23: "A drawing finishes without saving a shape, clearing recovery, or a successful retry repeats forever.",
  S19: "Waiting for geometry hides Undo or changes which edits the next Send includes.",
  S20: "Refresh reads the selected list twice, waits for siblings, or consumes another receipt's list.",
  S21: "A partial list, wrong API, moved Main or changed history becomes an editable base.",
  S22: "Sharing a list suppresses a late failure, grants stale edit rights or strands a drawing after restart.",
  S16: "A queued or newer preview writes ahead of the clicked Send and holds the only desktop write slot.",
  S17: "Waiting for Send blocks its own preview, loses the next edit or writes a stale draft after refresh.",
  S18: "A slow drawing after the receipt keeps a fresh preview waiting for a finished Send.",
  S15: "The pinned tab directory lacks per-tab versions, so the check never reaches dependent studios.",
  S14: "A fast receipt omits checked shared tabs, names unrelated ones, or adds late details to a newer Send.",
  S9: "The desktop serializes a preview feature read on the write queue, so a ready merge still waits.",
  S10: "An unavailable or unknown sibling hides a confirmed failure, or a transient lost read drops the check.",
  S11: "An interrupted Take back cannot resume, or a discard hides the outstanding warning.",
  S13: "A repair arrives before a delayed verdict, loses an unread sibling, or leaves a deleted feature broken.",
  S12: "A verified fix leaves a stale warning, or checking one studio clears another studio's failure.",
  S1: "A size Send asks for features or shapes before confirmation, or waits on a preview rebuild.",
  S2: "An old table, stale tip, unowned branch or wrong merge parent passes as the verified edit.",
  S3: "An invalid, mixed, locally doubtful or already broken edit bypasses the ordinary check.",
  S4: "Stop, a lost answer or restart repeats a merge, or loses the outstanding rebuild check.",
  S5: "A later Send hides a new failure, or an existing failure gets blamed on this Send.",
  S6: "Take back runs alone, reverts another row, overwrites a later edit or skips the normal check.",
  S7: "A delayed preview failure is ignored even though it arrived before merge.",
  S8: "A different draft, account, tab or workspace authorizes Send or Take back.",
  P1: "A preview of another version, account, tab or incomplete feature list supplies the verdict for Send.",
  P2: "Reusing the preview misses changed Main rows, foreign branch work, a lost pick or a broken dependent part.",
  P3: "Parallel reads outlive Stop, a failed handoff or a restart and make a newer Send ready.",
  P4: "Slow variable reads serialize independent checks or arrive too late to supply the checked copy.",
  P5: "Reading variables beside writes labels an older value as the result of the new revision.",
  DR: "A reference nobody can judge is merged without a word, or a good one is refused.",
  GO: "Going on after a lost answer lands a step twice, in the wrong place, or over someone's edit.",
  AP: "Not every problem is named, a cause is mistaken, or a branch with something missing can be merged.",
  SV: "What Onshape answered is lost, taken twice, or the panel is told something old.",
  RB: "The rollback bar runs out of moves, or puts a feature in the wrong place.",
  L1: "Main and the draft changed the same field, and one side wins silently.",
  L2: "One side deleted a feature the other edited, and the deletion wins silently.",
  L3: "An update overwrites a different field that someone changed in main.",
  L4: "The refresh after a merge drops draft edits made while the batch ran.",
  L5: "A failed or discarded batch takes the draft's edits with it.",
  L6: "A new feature refers to another by a placeholder that Onshape replaced.",
  L7: "A readable pick is frozen by sending Onshape's ids back.",
  L8: 'An unreadable saved batch counts as "no batch", and its branch is forgotten.',
  L9: "A draft order Onshape cannot express is applied as something else.",
  L10: "The same draft is applied again after its merge.",
  L11: "A crash between two saves skips the conflict check.",
  M1: "A failed rebuild is merged.",
  M2: "Main moved after the check and the old branch is merged anyway.",
  M3: "Main moves between the last check and the merge.",
  M4: "Someone edits the branch after its check.",
  M5: "Discard deletes a workspace the batch did not create.",
  M6: "A merge whose answer was lost is sent twice.",
  M7: "A merge or discard starts without the user.",
  M8: "An operation is written to main.",
  M9: "A write goes out as another account or API version, or after Onshape said stop.",
  M10: "Main's rollback bar hides features from the check.",
  M11: "Onshape names main as the new branch, and the batch writes to it.",
  M12: "Cleanup deletes a branch someone has worked on.",
  U1: "The batch ends in a state the user cannot get out of.",
  R1: "A 200 that changed nothing counts as done.",
  R2: "A failed rebuild behind a 200, or a feature without a state, counts as fine.",
  R15: "Onshape silently drops one pick of a feature and still says OK.",
  R3: "The batch is blamed for an old failure, or a new one is excused.",
  R4: "A lost merge is reported without reading main.",
  R5: 'The merge landed, the check after it could not run, and the batch says "failed".',
  R6: 'Discard after a landed merge says "discarded".',
  R7: "A new feature lands at another place than the draft shows.",
  R8: "Someone else deleted the branch.",
  R9: "A step whose answer was lost lands twice.",
  R10: "A lost branch creation leaves a branch nobody knows about.",
  R11: "Someone else's change is mistaken for this batch's merge.",
  R12: "The draft changed after the user reviewed it.",
  R13: "Two clicks start two batches or two merges.",
  R14: "An outside step starts before its state is saved.",
} as const;

const threadId = ThreadId.make("mcp:launch:cad/batch");
const accountId = OnshapeUserId.make("c".repeat(24));

const decodeFeature = Schema.decodeUnknownSync(OnshapeFeature);
const feature = (
  featureId: string,
  featureType: string,
  name: string,
  parameters: ReadonlyArray<object>,
) =>
  decodeFeature({
    btType: "BTMFeature-134",
    featureId,
    featureType,
    name,
    suppressed: false,
    parameters,
  });
const quantity = (parameterId: string, expression: string) => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
const pick = (id: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId: "entities",
  queries: [{ queryString: `query=qCreatedBy(makeId("${id}"), EntityType.EDGE);` }],
});
const variable = (id: string, name: string, value: string) =>
  feature(id, "assignVariable", `#${name}`, [
    { btType: "BTMParameterString-149", parameterId: "name", value: name },
    quantity("lengthValue", value),
  ]);
const fillet = (id: string, name: string, on: string, radius: string) =>
  feature(id, "fillet", name, [
    pick(on),
    quantity("radius", radius),
    { btType: "BTMParameterBoolean-144", parameterId: "tangentPropagation", value: true },
  ]);
const extrude = (id: string, name: string, on: string, depth: string) =>
  feature(id, "extrude", name, [pick(on), quantity("depth", depth)]);

/** A plate: a variable, a sketch, an extrude, a fillet on it, and an unrelated boss. */
const plate = [
  variable("Vheight", "height", "20 mm"),
  feature("Sketch", "newSketch", "Sketch 1", []),
  extrude("Extrude/1+0", "Extrude 1", "Sketch", "#height"),
  fillet("Fillet", "Fillet 1", "Extrude/1+0", "3 mm"),
  extrude("Boss", "Boss", "Sketch", "5 mm"),
];

type Change = (features: ReadonlyArray<OnshapeFeature>) => ReadonlyArray<OnshapeFeature>;
const setValue =
  (id: string, parameterId: string, expression: string): Change =>
  (features) =>
    features.map((one) =>
      one.featureId === id ? withParameter(one, parameterId, { expression }) : one,
    );
const setFlag =
  (id: string, parameterId: string, value: boolean): Change =>
  (features) =>
    features.map((one) =>
      one.featureId === id ? withParameter(one, parameterId, { value }) : one,
    );
const remove =
  (id: string): Change =>
  (features) =>
    features.filter((one) => one.featureId !== id);
const addAfter =
  (id: string, added: OnshapeFeature): Change =>
  (features) =>
    features.toSpliced(features.findIndex((one) => one.featureId === id) + 1, 0, added);
const addLast =
  (added: OnshapeFeature): Change =>
  (features) => [...features, added];
const all =
  (...changes: ReadonlyArray<Change>): Change =>
  (features) =>
    changes.reduce((now, change) => change(now), features);

/** Uses every kind of step: edit, add in the middle, add at the end on the new feature, delete. */
const everyKind = all(
  setValue("Vheight", "lengthValue", "35 mm"),
  addAfter("Extrude/1+0", extrude("new-pocket", "Pocket", "Sketch", "2 mm")),
  addLast(fillet("new-fillet", "Pocket fillet", "new-pocket", "1 mm")),
  remove("Boss"),
);
const everyKindInMain = [
  "#height 35 mm",
  "Sketch 1 ",
  "Extrude 1 #height",
  "Pocket 2 mm",
  "Fillet 1 3 mm",
  "Pocket fillet 1 mm",
];

const summary = (features: ReadonlyArray<OnshapeFeature>) =>
  features.map(
    (one) =>
      `${shownName(one)} ${valueOf(one, "lengthValue") ?? valueOf(one, "depth") ?? valueOf(one, "radius") ?? ""}`,
  );
const describeState = (state: CadBatchState) => JSON.stringify(state);
/** Nothing to say about it, and Onshape built what this computer built. */
const READY = {
  _tag: "ready-to-merge",
  problems: [],
  shape: { _tag: "same" },
} satisfies CadBatchState;

/** The tab of the first assembly in the stand-in. */
const ROBOT = "0".padStart(24, "5");
/** The tab of the Variable Studio in the tests that have one. */
const SIZES = "b".repeat(24);
const sizes: ReadonlyArray<FakeRow> = [
  { name: "width", type: "LENGTH", expression: "40 mm", description: "Of the plate" },
  { name: "height", type: "LENGTH", expression: "20 mm", description: "" },
  { name: "half", type: "LENGTH", expression: "#width / 2", description: "" },
];
const isRequestError = Schema.is(CadRequestError);
const report: Array<string> = [];

const startWorld = Effect.fn("startWorld")(function* (
  initial: ReadonlyArray<OnshapeFeature> = plate,
) {
  const onshape = makeFakeOnshape(initial);
  const config = yield* ServerConfig.ServerConfig;
  const file = NodePath.join(
    config.stateDir,
    "cad-batches",
    `${encodeURIComponent(threadId)}.json`,
  );
  const records = file.replace(/json$/, "steps.jsonl");
  NodeFS.rmSync(file, { force: true });

  const syncs = yield* Queue.unbounded<number | undefined>();
  /** The revisions that the mirror was told are in Onshape. */
  const merges = new Set<number>();
  /** The process dies right after this many more saves: later calls hang and later saves are lost. */
  let savesLeft = Number.POSITIVE_INFINITY;
  let saves = 0;
  let died = yield* Deferred.make<void>();
  let goodSavesLeft = Number.POSITIVE_INFINITY;
  let saveFailed = yield* Deferred.make<void>();
  const isDead = () => savesLeft <= 0;
  /** One save, unless the process has died or the disk is full. */
  const counted = <E>(save: Effect.Effect<void, E>, saveOnFullDisk: Effect.Effect<void, E>) =>
    Effect.suspend(() => {
      if (isDead()) return Effect.void;
      if (goodSavesLeft === 0) {
        return Deferred.succeed(saveFailed, undefined).pipe(Effect.andThen(saveOnFullDisk));
      }
      goodSavesLeft -= 1;
      saves += 1;
      savesLeft -= 1;
      return save.pipe(
        Effect.tap(() => (isDead() ? Deferred.succeed(died, undefined) : Effect.void)),
      );
    });
  let onPreviewLookup = Effect.void;
  let beforeSave = (_to: string, _from: string) => Effect.succeed(false);
  const layerDyingFileSystem = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      ...fs,
      exists: (path: string) =>
        path.includes("cad-previews/")
          ? onPreviewLookup.pipe(Effect.andThen(fs.exists(path)))
          : fs.exists(path),
      rename: (from: string, to: string) =>
        beforeSave(to, from).pipe(
          Effect.flatMap((fail) =>
            to === file
              ? counted(fs.rename(from, to), fs.rename(`${from}-the-disk-is-full`, to))
              : fs.rename(fail ? `${from}-the-disk-is-full` : from, to),
          ),
        ),
      writeFileString: (path, data, options) =>
        path === records
          ? counted(
              fs.writeFileString(path, data, options),
              fs.writeFileString(`${path}/the-disk-is-full`, data),
            )
          : fs.writeFileString(path, data, options),
    })),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  let shape: { readonly batchId: string; readonly microversionId: OnshapeMicroversionId } | null =
    null;
  let beforeSyncReads = () => {};
  let beforeImport = Effect.void;
  let settling = Effect.void;
  let robotStatus: Stream.Stream<CadAssemblyStatus | null> = Stream.make(null);
  let resumed = 0;
  let resumedShapes = 0;
  let failKeeping = false;
  let modelsFail: "fail" | "die" | false = false;
  const shapesSaved: Array<string> = [];
  let displayedModel: string | null = null;
  /** What the comparison with this computer's shape says, and what it was asked to compare. */
  const comparing = {
    withdrawn: new Set<NonNullable<CadLocalResult["partly"]>>(),
    /** The parts in the drawing with that model id. */
    drawnParts: {} as Record<string, ReadonlyArray<string>>,
    /** Onshape's shape of the last sync. */
    synced: null as Uint8Array | null,
    missingBase: false,
    failedDrawing: null as Deferred.Deferred<void> | null,
    bodyReads: 0,
    pictures: [] as Array<
      Parameters<CadLocalRebuilds.CadLocalRebuilds["Service"]["compareDraft"]>[0]
    >,
    verdict: null as CadDraftVerdict | null,
    /** While the shapes are compared, which is late in the check. */
    meanwhile: Effect.void as Effect.Effect<void>,
    check: { _tag: "same" } as CadShapeCheck,
    /** What is known of that before there is a shape, such as for a part that this computer builds differently. */
    before: null as Effect.Success<
      ReturnType<CadLocalRebuilds.CadLocalRebuilds["Service"]["whyNotCompared"]>
    >,
    asked: [] as Array<Parameters<CadLocalRebuilds.CadLocalRebuilds["Service"]["compareSent"]>[0]>,
  };
  /** By part id, what a batch's shape was given as names. */
  const looksShown: Array<Readonly<Record<string, string | undefined>>> = [];
  let faceMakers: ReadonlyMap<string, ReadonlyArray<string>> = new Map();
  const clicks = { merge: 0, discard: 0 };
  let draft: CadDraft;
  // A refresh leaves this tab available for restore, outside the live document.
  let sibling: CadDraft | undefined;
  let clean: CadDraft | undefined;
  /** Another document of the same user, empty. */
  const elsewhere = makeFakeOnshape([]);
  const places = {
    here: { onshape, documentId: "d".repeat(24), elementId: "e".repeat(24) },
    elsewhere: { onshape: elsewhere, documentId: "9".repeat(24), elementId: "8".repeat(24) },
  };
  const linkOf = (where: keyof typeof places) => {
    const { onshape: target, documentId, elementId } = places[where];
    return `https://cad.onshape.com/documents/${documentId}/w/${target.mainId}/e/${elementId}`;
  };
  /** The Part Studio the draft goes to. */
  let place: keyof typeof places = "here";
  /** Without one, the thread has only its robot. */
  let isPartOpen = true;
  /** The tabs that were opened for a send. */
  const openedTabs: Array<string> = [];
  /** What others do while a send opens a part: until it takes the place of the last one, and right after. */
  const opening = { before: () => {}, after: () => {} };
  /** The revision that the draft's history began with. */
  let historySince = 0;
  const importMain = (revision: number) => {
    historySince = revision;
    const { onshape: target, documentId, elementId } = places[place];
    const main = target.main();
    const features = target.readMain();
    const manifest: CadManifest = {
      formatVersion: 1,
      name: "Plate",
      source: {
        documentId: OnshapeDocumentId.make(documentId),
        workspaceId: target.mainId,
        elementId: OnshapeElementId.make(elementId),
        microversionId: main.microversion,
      },
      accountId,
      apiVersion: "v17",
      serializationVersion: "1.2.26",
      libraryVersion: 3149,
      featureStatuses: target.reportedStatuses(),
      ...(target.isMainRolledToEnd() ? { isRolledToEnd: true } : {}),
      syncedAt: "2026-12-23T00:00:00.000Z",
    };
    draft = {
      manifest,
      baseFeatures: features,
      workingFeatures: features,
      variableTables: [],
      variableStudios: Object.entries(main.tables).map(([tab, rows]) => ({
        elementId: OnshapeElementId.make(tab),
        name: tableName(tab),
        variables: rows.map((row) => ({ ...row, value: "as Onshape worked it out" })),
      })),
      variableChanges: [],
      revision,
      operations: [],
      workingFilesProblem: null,
      historySince,
    };
    return manifest;
  };
  importMain(1);

  const hasEdits = () =>
    draft.workingFeatures !== draft.baseFeatures || draft.variableChanges.length > 0;

  /** As the mirror does without permission to drop anything. */
  const syncKeepingEdits = Effect.suspend(() => {
    beforeSyncReads();
    const { baseFeatures: known, workingFeatures, workingFilesProblem, partLooks } = draft;
    if (!sameFeatureJson(known, places[place].onshape.main().studio.features))
      return Effect.fail(new CadRequestError({ reason: "draft-has-edits" }));
    importMain(draft.revision + 1);
    draft = { ...draft, workingFeatures, workingFilesProblem, ...(partLooks && { partLooks }) };
    return Effect.void;
  });
  const local = yield* SubscriptionRef.make<CadLocalRebuilds.RebuildState>({
    rebuilding: null,
    result: null,
  });
  let signedIn = accountId;
  let sessions: Stream.Stream<OnshapeSession> = Stream.empty;
  const sessionStarted = yield* Deferred.make<void>();
  let sessionReads = 0;
  /** Holds a check between its look at the open card and its first step. */
  let heldSession: {
    readonly asked: Deferred.Deferred<void>;
    readonly goOn: Deferred.Deferred<void>;
  } | null = null;
  let immediateSize: number | undefined;
  let immediateFeature: number | undefined;
  let listVersions = false;
  let desktopQueue: Semaphore.Semaphore | undefined;
  const accounts = new Set([accountId]);
  const bridge: OnshapeBridge.OnshapeBridge["Service"] = {
    call: (call) =>
      Effect.suspend(() => {
        if (isDead()) return Effect.never;
        if (signedIn !== accountId && call.accountId !== signedIn)
          return Effect.fail(new OnshapeSignedOutError());
        const isElsewhere = call.path.includes(places.elsewhere.documentId);
        const request = (isElsewhere ? elsewhere : onshape).call(call);
        const answer =
          desktopQueue && call.route === "apply" ? desktopQueue.withPermit(request) : request;
        if (!listVersions || !isListRead(call)) return answer;
        return answer.pipe(
          Effect.map((reply) => ({
            ...reply,
            body: {
              ...(typeof reply.body === "object" && reply.body),
              serializationVersion: "1.2.26",
              libraryVersion: 3200,
            },
          })),
        );
      }),
    session: Stream.suspend(() => {
      sessionReads++;
      Deferred.doneUnsafe(sessionStarted, Effect.void);
      const session = sessions;
      const held = heldSession;
      if (!held) return session;
      return Stream.fromEffect(
        Deferred.succeed(held.asked, undefined).pipe(Effect.andThen(Deferred.await(held.goOn))),
      ).pipe(Stream.drain, Stream.concat(session));
    }),
  };
  const on = {
    documentId: OnshapeDocumentId.make(places.here.documentId),
    workspaceId: onshape.mainId,
    elementId: OnshapeElementId.make(ROBOT),
  };
  /** The parts placed on the robot, and what the draft and Onshape have for them. */
  const placing = {
    revision: 1,
    parts: [] as ReadonlyArray<CadPlacedPart>,
    /** The robot as of the last sync. */
    robot: { sources: [], pieces: [] } as Robot,
    robotAt: OnshapeMicroversionId.make("0".repeat(24)),
    /** This computer could build all of the draft. */
    isWhole: true,
    /** Null for one body for each extrude, on both sides. */
    here: null as ReadonlyArray<DraftBody> | null,
    inOnshape: null as ReadonlyArray<DraftBody> | null,
    syncs: 0,
    /** The shapes that the assembly was told to expect after a merge. */
    holdDrawing: undefined as CadPlacedSends.CadPlacedSends["Service"]["holdDrawing"] | undefined,
    keepSentDrawing: undefined as
      | CadPlacedSends.CadPlacedSends["Service"]["keepSentDrawing"]
      | undefined,
    branchModel: "what Onshape rebuilt",
    sentPictures: [] as string[],
    checkedPictures: [] as string[],
    expectedShapes: [] as Array<readonly [version: string, modelId: string]>,
    movedTooLate: [] as ReadonlyArray<CadPlacedPart>,
    /** New ids of features cannot be noted. */
    isDiskFull: false,
    newIds: [] as ReadonlyArray<NewId>,
    /** Whether this Weaver holds new parts to others, as of the next start. */
    canHold: true,
    /** The Part Studios of the robot's document that it finds, the best first. */
    studios: [places.here.elementId] as ReadonlyArray<string>,
    /** Those of them that are gone since the robot was read. */
    deleted: [] as ReadonlyArray<string>,
  };
  const bodiesOf = (ids: ReadonlyArray<OnshapeFeatureId>, prefix = "") =>
    ids.map((madeBy): DraftBody => ({
      partId: `${prefix}${madeBy}`,
      name: madeBy,
      box: { min: [0, 0, 0], max: [1, 1, 1] },
      part: { _tag: "draft", madeBy, nth: 0, since: draft.placementSince ?? historySince },
    }));
  const isExtrude = ({ featureType }: OnshapeFeature) => featureType === "extrude";
  type SyncPart = CadPartAndRobot.CadPartAndRobot["Service"]["syncPart"];
  let keepLater = false;
  let lastSent: Parameters<SyncPart>[0]["sent"];
  const syncPart: SyncPart = ({
    sent,
    discardRevision,
    expectedMicroversionId,
    keep,
    alreadyAdded,
  }) =>
    Effect.gen(function* () {
      if (keep && draft.manifest) {
        const before = draft;
        const target = places[place].onshape;
        const main = {
          baseFeatures: target.readMain(),
          variableStudios: draft.variableStudios,
          source: draft.manifest.source,
          alreadyAdded,
        };
        const moved = yield* rebaseExternal(
          draft,
          main,
          draft,
          target.main().microversion,
          undefined,
        );
        importMain(before.revision + 1);
        draft = {
          ...draft,
          ...moved,
          placementSince: before.placementSince ?? before.historySince,
        };
        return;
      }
      if (discardRevision === undefined) return yield* syncKeepingEdits;
      yield* beforeImport;
      lastSent = sent;
      yield* Queue.offer(syncs, discardRevision);
      if (draft.manifest === null) {
        return yield* new CadRequestError({ reason: "not-in-onshape" });
      }
      if (sent && keepLater && discardRevision < draft.revision) {
        const old = draft;
        importMain(old.revision + 2);
        const move = afterSend(sentForTab(sent, old)!, old, {
          ...draft,
          source: draft.manifest!.source,
        });
        const later = yield* move(old);
        draft = { ...draft, ...later, placementSince: old.placementSince ?? old.historySince };
        if (sibling?.manifest) {
          const source = {
            ...sibling.manifest.source,
            microversionId: draft.manifest!.source.microversionId,
          };
          const baseFeatures = onshape.main().tabs[source.elementId]!.features;
          const tab = sentForTab(sent, sibling)!;
          const edits = yield* afterSend(tab, sibling, { ...draft, baseFeatures, source })(sibling);
          sibling = {
            ...sibling,
            ...edits,
            baseFeatures,
            manifest: { ...sibling.manifest, source },
          };
          draft = { ...draft, documentHistory: old.documentHistory! };
        }
        sent.onRebased?.((before) => (before === old.revision ? draft.revision : old.revision + 1));
        return;
      }
      if (discardRevision !== draft.revision) {
        return yield* new CadRequestError({ reason: "draft-changed" });
      }
      beforeSyncReads();
      const mainNow = places[place].onshape.main().microversion;
      if (expectedMicroversionId !== undefined && expectedMicroversionId !== mainNow) {
        return yield* new CadRequestError({ reason: "main-keeps-changing" });
      }
      importMain(draft.revision + 1);
      onshape.events.push("Weaver: refreshes the draft from main");
    });
  const layerWorld = CadBatches.layer.pipe(
    Layer.provide(
      Layer.succeed(CadPartAndRobot.CadPartAndRobot)({
        syncPart,
        settled: () => settling,
        followMerge: ({ source }) =>
          Effect.sync(() => {
            const isMain = source.microversionId === places[place].onshape.main().microversion;
            onshape.events.push(
              `Weaver: brings the robot up to ${isMain ? "main" : "another state"}`,
            );
          }),
        openPart: () => Effect.die("A batch opens nothing."),
        preload: () => Effect.die("unused"),
        openRobot: () => Effect.die("A batch opens nothing."),
        syncRobot: (input) =>
          input.resume
            ? Effect.sync(() => {
                resumed++;
              })
            : Effect.die("unused"),
        partLag: () => Effect.die("unused"),
        lags: () => Effect.die("unused"),
        partStatus: () => Stream.die("unused"),
        robotStatus: () => robotStatus,
      }),
    ),
    Layer.provide(
      Layer.succeed(CadPlacedSends.CadPlacedSends)({
        take: ({ revision, draftRevision }) =>
          Effect.suspend(() => {
            const { parts, robot, here } = placing;
            if (draftRevision !== draft.revision)
              return Effect.fail(new CadRequestError({ reason: "draft-changed" }));
            if (revision !== placing.revision)
              return Effect.fail(new CadRequestError({ reason: "places-changed" }));
            const extrudes = draft.workingFeatures.filter(isExtrude);
            const own = bodiesOf(
              extrudes.map(({ featureId }) => featureId),
              "here ",
            );
            const fromOnshape = new Set(draft.baseFeatures.map(({ featureId }) => featureId));
            const inDraft = parts.flatMap((one) => {
              const { part } = one;
              if (part._tag === "known") return [one];
              const now = asInDraft(
                part,
                { since: draft.placementSince ?? historySince, fromOnshape },
                placing.newIds,
              );
              const isMade = (here ?? own).some((body) => sameJson(body.part, now));
              return now && isMade ? [{ ...one, part: now }] : [];
            });
            if (inDraft.length < parts.length)
              return Effect.fail(new CadRequestError({ reason: "placed-part-gone" }));
            return Effect.succeed({
              assembly: "Robot",
              parts: inDraft,
              robot,
              robotAt: placing.robotAt,
              isWhole: placing.isWhole,
              bodies: here ?? own,
            });
          }),
        holdDrawing: (input) => placing.holdDrawing?.(input) ?? null,
        keepSentDrawing: (input) =>
          placing.keepSentDrawing?.(input) ??
          Effect.sync(() => {
            const { localModelId, checkedModelId } = input;
            if (localModelId) placing.sentPictures.push(localModelId);
            if (checkedModelId) placing.checkedPictures.push(checkedModelId);
          }),
        expectShape: ({ tab, modelId }) =>
          Effect.sync(() => void placing.expectedShapes.push([tab.microversionId, modelId])),
        rename: ({ newIds }) =>
          Effect.suspend(() => {
            if (placing.isDiskFull)
              return Effect.fail(new CadRequestError({ reason: "storage-failed" }));
            placing.newIds = [...placing.newIds, ...newIds];
            return Effect.void;
          }),
        draftBodies: ({ draft: clicked }) =>
          Effect.suspend(() => {
            comparing.bodyReads++;
            const extrudes = clicked.workingFeatures.filter(isExtrude);
            return Effect.succeed(
              placing.here ??
                bodiesOf(
                  extrudes.map(({ featureId }) => featureId),
                  "here ",
                ),
            );
          }),
        copiesOn: () =>
          Effect.sync(() => (placing.parts.some(({ part }) => part._tag === "draft") ? on : null)),
        studioFor: ({ tried }) =>
          Effect.sync(() => {
            const next = placing.studios.find((id) => !tried.some((one) => one === id));
            return next === undefined ? null : OnshapeElementId.make(next);
          }),
        whileAsSeen: ({ revision }, work) =>
          Effect.gen(function* () {
            if (revision !== placing.revision)
              return yield* new CadRequestError({ reason: "places-changed" });
            return yield* work;
          }),
        areAsTaken: ({ parts }) =>
          Effect.sync(() =>
            // A restart reads them from the disk.
            parts.every(({ placedId, place }) =>
              placing.parts.some((now) => now.placedId === placedId && sameJson(now.place, place)),
            ),
          ),
        whileAsTaken: ({ parts }, work) =>
          Effect.gen(function* () {
            const isStill = parts.every(({ placedId, place }) =>
              placing.parts.some((now) => now.placedId === placedId && sameJson(now.place, place)),
            );
            if (!isStill) return yield* new CadRequestError({ reason: "places-changed" });
            return yield* work;
          }),
        bodiesIn: ({ buildOrder }) =>
          Effect.sync(() => {
            const extrudes = onshape
              .branches()
              .flatMap(({ studio }) => studio.features.filter(isExtrude));
            const isKnown = new Set(extrudes.map(({ featureId }) => featureId));
            return placing.inOnshape ?? bodiesOf(buildOrder.filter((id) => isKnown.has(id)));
          }),
        refresh: () => Effect.sync(() => void (placing.syncs += 1)),
        settle: ({ sent }) =>
          Effect.sync(() => {
            const isSent = (one: CadPlacedPart) =>
              sent.some(({ placedId }) => placedId === one.placedId);
            const isAsSent = (one: CadPlacedPart) =>
              sent.some((other) => sameJson(other.place, one.place));
            const moved = placing.parts.filter((one) => isSent(one) && !isAsSent(one));
            placing.movedTooLate = [...placing.movedTooLate, ...moved];
            placing.parts = placing.parts.filter((one) => !isSent(one));
            placing.syncs += 1;
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(CadMirror.CadMirror)({
        committedEdits: () => Stream.empty,
        committedSizes: () => Stream.empty,
        isCurrentSize: () => Effect.succeed(false),
        isDrawingCurrent: () => Effect.die("unused"),
        sizesBeforeSend: () => undefined,
        hasPart: () => Effect.die("unused"),
        hasSmallPart: () => Effect.die("unused"),
        sketchText: () => Effect.succeed(null),
        preparePicks: () => Effect.die("unused"),
        preparedUsers: () => Effect.die("unused"),
        learnTabVersion: () => Effect.die("unused"),
        resumeShape: () =>
          Effect.gen(function* () {
            if (!comparing.missingBase) return null;
            resumedShapes++;
            // The mirror logs a failed download and finishes its fiber normally.
            if (comparing.failedDrawing) {
              const failed = comparing.failedDrawing;
              comparing.failedDrawing = null;
              return yield* Effect.forkChild(
                Deferred.succeed(failed, undefined).pipe(Effect.asVoid),
              );
            }
            return yield* Effect.forkChild(
              Effect.yieldNow.pipe(
                Effect.map(() => {
                  comparing.missingBase = false;
                  comparing.before = null;
                }),
              ),
            );
          }),
        importPartStudio: ({ url, discardRevision }, only) =>
          Effect.gen(function* () {
            opening.before();
            // Somebody has deleted that tab.
            if (placing.deleted.some((tab) => url.endsWith(tab)))
              return yield* new CadRequestError({ reason: "not-a-part-studio" });
            if (only !== undefined) {
              if (only.revision !== (isPartOpen ? draft.revision : null))
                return yield* new CadRequestError({ reason: "draft-changed" });
              yield* only.during(Effect.void);
            }
            if (isPartOpen && discardRevision !== undefined && discardRevision !== draft.revision)
              return yield* new CadRequestError({ reason: "draft-changed" });
            if (isPartOpen && discardRevision === undefined && hasEdits())
              return yield* new CadRequestError({ reason: "draft-has-edits" });
            openedTabs.push(url.split("/").at(-1)!);
            isPartOpen = true;
            place = "here";
            const manifest = importMain(draft.revision + 1);
            const { revision } = draft;
            if (url === linkOf("here")) {
              opening.after();
              return revision;
            }
            // Another tab, whose rollback bar somebody has left in the middle.
            const { isRolledToEnd: _, ...rest } = manifest;
            const source = {
              ...manifest.source,
              elementId: OnshapeElementId.make(openedTabs.at(-1)!),
            };
            draft = { ...draft, manifest: { ...rest, source } };
            return revision;
          }),
        startPart: () => Effect.die("A batch starts no part."),
        // As the real one: whatever it refuses leaves the draft as it is.
        setTarget: ({ revision, url }) =>
          Effect.gen(function* () {
            if (revision !== draft.revision) {
              return yield* new CadRequestError({ reason: "draft-changed" });
            }
            if (draft.baseFeatures.length > 0) {
              return yield* new CadRequestError({ reason: "already-in-onshape" });
            }
            const next = url === linkOf("elsewhere") ? "elsewhere" : "here";
            const featureCount = places[next].onshape.readMain().length;
            if (featureCount > 0) return yield* new CadTargetNotEmptyError({ featureCount });
            const { workingFeatures, partLooks } = draft;
            const began = historySince;
            place = next;
            importMain(revision + 1);
            // What was placed of the draft before is still of it.
            historySince = began;
            draft = {
              ...draft,
              workingFeatures,
              historySince,
              ...(partLooks && { partLooks }),
            };
            return { revision: draft.revision };
          }),
        updateDraft: () => Effect.succeed({ revision: draft.revision }),
        inSteps: (_threadId, edit) => edit,
        settled: () => Effect.void,
        status: () => Stream.empty,
        readHistory: () => Effect.succeed([]),
        readDraftVersion: () => Effect.fail(new CadRequestError({ reason: "unknown-version" })),
        saveMilestone: () => Effect.die("A batch saves no milestone."),
        milestoneDraft: () => Effect.die("unused"),
        whileRestorable: () => Effect.die("unused"),
        readMilestone: () => Effect.die("A batch reads no milestone."),
        restoreMilestone: () => Effect.die("A batch never changes the draft."),
        milestones: () => Stream.empty,
        requests: () => Stream.empty,
        wentBackTo: () => Effect.succeed(null),
        readDocument: () =>
          Effect.suspend(() =>
            isPartOpen
              ? Effect.succeed(
                  clean
                    ? [clean, draft]
                    : draft.documentHistory && sibling
                      ? [draft, { ...sibling, revision: draft.revision }]
                      : [draft],
                )
              : Effect.fail(new CadRequestError({ reason: "no-local-copy" })),
          ),
        readDraft: () =>
          Effect.suspend(() =>
            isPartOpen
              ? Effect.succeed(clean ?? draft)
              : Effect.fail(new CadRequestError({ reason: "no-local-copy" })),
          ),
        noteMerge: ({ draftRevision }) => Effect.sync(() => void merges.add(draftRevision)),
        sync: (input) =>
          input.sent ? syncPart(input) : Effect.die("The robot would stay behind."),
      }),
    ),
    Layer.provide(
      Layer.succeed(CadModels.CadModels)({
        read: ({ source }) =>
          source._tag === "batch" && shape?.batchId === source.batchId && displayedModel
            ? Effect.succeed({
                source,
                microversionId: shape.microversionId,
                modelId: displayedModel,
                relativeUrl: "/model",
                byteLength: 1,
              })
            : Effect.fail(new CadRequestError({ reason: "no-model" })),
        save: (input) =>
          Effect.suspend(() => {
            if (modelsFail === "die") return Effect.die(new Error("EBUSY: build folder"));
            if (modelsFail) return Effect.fail(new CadRequestError({ reason: "storage-failed" }));
            const { source, microversionId } = input;
            const modelId = input.solidParts.has("JHD") ? "other tab" : placing.branchModel;
            if (source._tag === "batch" && !input.comparisonOnly) {
              shape = { batchId: source.batchId, microversionId };
              displayedModel = modelId;
            }
            shapesSaved.push(new TextDecoder().decode(input.facesGlb));
            faceMakers = input.faceFeatureIds;
            return Effect.succeed({
              source,
              microversionId,
              modelId,
              url: "",
              details: { _tag: "none" },
            } as never);
          }),
        syncedCopies: () => Effect.succeed([]),
        adoptSynced: () => Effect.die("Only the mirror adopts a model"),
        noteFaceMakers: () => Effect.die("Only the mirror adopts a model"),
        dropSynced: () => Effect.void,
        saveLocal: () => Effect.succeed(true),
        keptMilestone: () => Effect.succeed(null),
        noteDraftShape: () => Effect.void,
        keptChanges: Stream.empty,
        keptMilestones: () => Effect.succeed(new Set()),
        dropLocal: () => Effect.void,
        shapesOf: (_, base) => {
          const source = draft.manifest?.source;
          const pending =
            comparing.missingBase &&
            base?.elementId === source?.elementId &&
            base?.microversionId === source?.microversionId;
          return Effect.succeed({
            onshapePath: null,
            synced: pending ? "other" : "same",
            ...(pending && { referencePending: true as const }),
            storedAt: null,
            partsWithoutShape: 0,
            localRevision: null,
            milestoneId: null,
          });
        },
        keepPreview: ({ batchId }) =>
          Effect.sync(() => {
            if (failKeeping) {
              shape = null;
              throw new Error("preview file disappeared");
            }
            return shape?.batchId === batchId;
          }),
        lookBatch: ({ batchId, looks }) =>
          Effect.sync(() => {
            if (shape?.batchId !== batchId) return null;
            looksShown.push(Object.fromEntries([...looks].map(([id, { name }]) => [id, name])));
            return "what Onshape rebuilt";
          }),
        dropBatch: ({ batchId }) =>
          Effect.suspend(() => {
            if (modelsFail === "die") return Effect.die(new Error("EBUSY: build folder"));
            if (shape?.batchId === batchId) shape = null;
            return Effect.void;
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(CadLocalRebuilds.CadLocalRebuilds)({
        current: () =>
          SubscriptionRef.get(local).pipe(
            Effect.map((state) =>
              immediateSize === undefined && immediateFeature === undefined
                ? state
                : {
                    ...state,
                    ...(immediateSize !== undefined && { immediateSize }),
                    ...(immediateFeature !== undefined && { immediateFeature }),
                  },
            ),
          ),
        watch: () => SubscriptionRef.changes(local),
        rebuild: () => Effect.die("A batch needs no preview."),
        rebuildMilestone: () => Effect.die("A batch needs no milestone."),
        releaseAssembly: Effect.void,
        withEstimates: (_, states) => states,
        preparePart: () => Effect.die("unused"),
        isBlocked: (partly) => comparing.withdrawn.has(partly),
        comparePreview: () => Effect.die("Assembly placement only"),
        compareDraft: (input) => {
          comparing.pictures.push(input);
          return Effect.as(comparing.meanwhile, comparing.verdict);
        },
        compareSent: (input) =>
          Effect.gen(function* () {
            comparing.asked.push(input);
            yield* comparing.meanwhile;
            return comparing.before ?? comparing.check;
          }),
        headerForSend: () => Effect.die("unused"),
        checkSizesForPick: () => Effect.die("unused"),
        drawingFile: () => Effect.sync(() => comparing.synced),
        partsOfDrawing: (_, model) =>
          Effect.sync(
            () =>
              comparing.drawnParts[String(model)]?.map((partId) => ({
                partId,
                name: `Block ${partId}`,
                shape: "",
              })) ?? null,
          ),
        whyNotCompared: () => Effect.sync(() => comparing.before),
      }),
    ),
    Layer.provide(Layer.succeed(OnshapeBridge.OnshapeBridge)(bridge)),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig)(config)),
    Layer.provide(layerDyingFileSystem),
    Layer.provide(Layer.sync(CanHold)(() => placing.canHold)),
  );
  // Each start is a new process: nothing but the file carries over.
  let running: { batches: CadBatches.CadBatches["Service"]; scope: Scope.Closeable } | undefined;
  const start = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithMemoMap(layerWorld, yield* Layer.makeMemoMap, scope);
    running = { batches: Context.get(context, CadBatches.CadBatches), scope };
  });
  yield* start;
  const batches = () => running!.batches;
  const stop = Effect.suspend(() => Scope.close(running!.scope, Exit.void));
  yield* Effect.addFinalizer(() => stop);

  const read = Effect.suspend(() =>
    batches().latest({ threadId }).pipe(Stream.runHead, Effect.map(Option.getOrNull)),
  );
  const waitFor = (isDone: (state: CadBatchState) => boolean) =>
    Effect.suspend(() =>
      batches()
        .latest({ threadId })
        .pipe(
          Stream.filter((batch): batch is CadBatch => batch !== null && isDone(batch.state)),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("20 seconds"),
          Effect.tap((batch) =>
            Effect.sync(() => onshape.events.push(`Batch: ${describeState(batch.state)}`)),
          ),
        ),
    );
  /** The batch once the user can act on it. A merge that landed may still be checking main. */
  const settled = waitFor(({ _tag }) => !["applying", "checking", "merging"].includes(_tag));
  /** The batch once nothing goes on by itself any more. One that merges by itself is ready in between. */
  const rested = Effect.suspend(() =>
    batches()
      .latest({ threadId })
      .pipe(
        Stream.filter(
          (batch): batch is CadBatch =>
            batch !== null &&
            !["applying", "checking", "merging", "merged-unverified"].includes(batch.state._tag) &&
            !(batch.agreed && batch.state._tag === "ready-to-merge"),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("20 seconds"),
      ),
  );
  /** The batch once a merge has landed and main has been checked. */
  const landed = waitFor(({ _tag }) => _tag === "merged" || _tag === "merged-broken");

  const click = (name: string) => void onshape.events.push(`User: clicks ${name}`);

  const previewDeletes = new Set<OnshapeCall>();
  const checkWrite = (call: OnshapeCall) => {
    // M8, R14: checked on every write of every scenario.
    if (!isMerge(call) && !isCreateBranch(call)) {
      assert.notInclude(call.path, onshape.mainId, "wrote to main");
    }
    const preview = NodePath.join(
      config.stateDir,
      "cad-previews",
      places[place].documentId + ".json",
    );
    const readSaved = (name: string) =>
      JSON.parse(NodeFS.readFileSync(name, "utf8")) as { readonly batch: CadBatch };
    const privateBatch = NodeFS.existsSync(preview) ? readSaved(preview) : null;
    const id = privateBatch?.batch.branchWorkspaceId;
    const isPreview =
      privateBatch &&
      ((isCreateBranch(call) && JSON.stringify(call).includes("preview")) ||
        (id && call.path.includes(id)));
    if (isDeleteBranch(call)) {
      // Also one that a check has left for later.
      const folder = NodePath.dirname(preview);
      const isLeft = (NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder) : [])
        .filter((name) => name.endsWith(".pending.json"))
        .map((name) => readSaved(NodePath.join(folder, name)).batch)
        .some((left) => left.branchWorkspaceId && call.path.includes(left.branchWorkspaceId));
      if (isPreview || isLeft) previewDeletes.add(call);
      return;
    }
    // `applyElsewhere` makes its branch while the first chat has a card.
    const third = NodePath.join(NodePath.dirname(file), "a%20third%20chat.json");
    const isOfThird = isCreateBranch(call) && NodeFS.existsSync(third);
    const saved = isPreview ? privateBatch : readSaved(isOfThird ? third : file);
    // A bar that was left in the middle goes back to the end before the check reads the branch.
    if (isBarMove(call) && saved.batch.state._tag === "checking") return;
    assert.strictEqual(saved.batch.state._tag, isMerge(call) ? "merging" : "applying");
  };
  onshape.beforeWrite(checkWrite);
  elsewhere.beforeWrite(checkWrite);

  return {
    onshape,
    elsewhere,
    file,
    records,
    read,
    lastSend: Effect.suspend(() => batches().lastSend({ threadId })),
    settled,
    landed,
    rested,
    sizeProblem: Effect.suspend(() =>
      batches()
        .latest({ threadId })
        .pipe(
          Stream.map((batch) => batch?.brokenSizes),
          Stream.filter((value) => value !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("3 seconds"),
        ),
    ),
    takeBackSizes: (undoSizeSend: CadBatchId) =>
      Effect.suspend(() => {
        click("Take back");
        clicks.merge += 1;
        return batches().apply({
          threadId,
          revision: draft.revision,
          mergesWhenClean: true,
          undoSizeSend,
        });
      }),
    previewDeletes,
    accounts,
    onRestart: (changes: Stream.Stream<OnshapeSession>) => {
      sessions = changes;
    },
    switchAccount: () => {
      signedIn = OnshapeUserId.make("7".repeat(24));
      accounts.add(signedIn);
      draft = { ...draft, manifest: { ...draft.manifest!, accountId: signedIn } };
    },
    sessionStarted: Deferred.await(sessionStarted),
    sessionReads: () => sessionReads,
    holdSession: Effect.gen(function* () {
      const held = { asked: yield* Deferred.make<void>(), goOn: yield* Deferred.make<void>() };
      heldSession = held;
      return {
        asked: Deferred.await(held.asked),
        goOn: Effect.suspend(() => {
          heldSession = null;
          return Deferred.succeed(held.goOn, undefined);
        }),
      };
    }),
    immediateFeature: () => {
      immediateFeature = draft.revision;
    },
    immediateSize: () => {
      immediateSize = draft.revision;
    },
    watch: () => batches().watchDraft({ threadId }),
    checkDraft: (draftRevision = draft.revision) =>
      batches().checkDraft({ threadId, draftRevision }),
    previous: (draftRevision: number) => batches().currentVerdict({ threadId, draftRevision }),
    verdict: () => batches().currentVerdict({ threadId }),
    observed: () => batches().previewStatus({ threadId }),
    previewStatus: (result?: CadLocalResult) =>
      batches()
        .previewStatus({ threadId }, result)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
    placementPreview: () => batches().previewFor(threadId, draft.revision),
    preview: () => batches().previewFor(threadId, draft.revision).pipe(Stream.runLast),
    /** The check of a chat that has the same draft and has sent nothing. */
    previewsElsewhere: () => batches().previewFor(ThreadId.make("another chat"), draft.revision),
    previewElsewhere: () =>
      batches().previewFor(ThreadId.make("another chat"), draft.revision).pipe(Stream.runLast),
    applyElsewhere: Effect.suspend(() =>
      batches().apply({ threadId: ThreadId.make("a third chat"), revision: draft.revision }),
    ),
    previewSignedOut: () => {
      sessions = Stream.make({ _tag: "signed-out" });
      return batches()
        .previewFor(threadId, draft.revision)
        .pipe(Stream.runLast, Effect.map(Option.getOrThrow));
    },
    rebuilding: (original?: "incomplete" | "unknown") =>
      SubscriptionRef.set(local, {
        rebuilding: draft.revision,
        result: null,
        ...(original && { original }),
      }),
    localDrawing: SubscriptionRef.changes(local),
    originalDrawing: (picture: NonNullable<CadLocalRebuilds.RebuildState["picture"]>) =>
      SubscriptionRef.set(local, { rebuilding: draft.revision, result: null, picture }),
    withdrawDrawing: SubscriptionRef.update(local, (state) => {
      if (!state.result?.partly) return state;
      const { partly, ...result } = state.result;
      comparing.withdrawn.add(partly);
      return { ...state, result };
    }),
    built: (
      complete = false,
      partly?: CadLocalResult["partly"],
      coverage?: CadLocalResult["coverage"],
    ) =>
      SubscriptionRef.set(local, {
        rebuilding: null,
        result: {
          draftRevision: draft.revision,
          features: [],
          leftOut: [],
          modelId: complete ? "here" : null,
          ...(partly && { partly }),
          ...(coverage && { coverage }),
          stop: complete
            ? null
            : { featureId: null, reason: "not-supported", message: "Custom feature" },
        },
      }),
    draft: () => draft,
    lastSent: () => lastSent,
    sharedWith: (name: string) => {
      draft = {
        ...draft,
        variableStudios: draft.variableStudios.map((table) => ({ ...table, usedBy: [name] })),
      };
    },
    withLocalVariable: () => {
      draft = { ...draft, variableTables: [{ variables: [{ ...sizes[0]!, value: "40 mm" }] }] };
    },
    includeListVersions: () => {
      listVersions = true;
    },
    serializeDesktopWrites: (queue: Semaphore.Semaphore) => {
      desktopQueue = queue;
    },
    keepLaterEdits: () => {
      keepLater = true;
    },
    syncKeeping: Effect.suspend(() =>
      batches().sync({ threadId, keep: { revision: draft.revision } }),
    ),
    changeOther: (change: Change) => {
      draft = { ...draft, revision: draft.revision + 1 };
      sibling = { ...sibling!, workingFeatures: change(sibling!.workingFeatures) };
    },
    otherDraft: () => sibling!,
    selectClean: (tab?: string) => {
      draft = {
        ...draft,
        revision: draft.revision + 1,
        documentHistory: { undo: true, redo: false, undoPart: true },
      };
      clean = undefined;
      if (!tab) return;
      onshape.addEditable(tab);
      const manifest = draft.manifest!;
      clean = {
        ...draft,
        manifest: {
          ...manifest,
          source: { ...manifest.source, elementId: OnshapeElementId.make(tab) },
        },
        workingFeatures: draft.baseFeatures,
        historySince: draft.revision,
      };
    },
    editOther: (tab: string, change: Change) => {
      onshape.addEditable(tab);
      const manifest = draft.manifest!;
      const source = { ...manifest.source, elementId: OnshapeElementId.make(tab) };
      draft = {
        ...draft,
        revision: draft.revision + 1,
        documentHistory: { undo: true, redo: false, undoPart: true },
      };
      sibling = {
        ...draft,
        manifest: { ...manifest, source, name: "Arm" },
        workingFeatures: change(draft.baseFeatures),
      };
    },
    restoreOtherHistory: () => {
      if (!sibling?.documentHistory) return assert.fail("No earlier draft to restore");
      draft = { ...draft, revision: draft.revision + 1, documentHistory: sibling.documentHistory };
    },
    // Restoring a different copy of the same revision leaves the tab name and change count intact.
    restoreOther: (change: Change) => {
      if (!sibling) throw new Error("No second tab");
      sibling = { ...sibling, workingFeatures: change(sibling.baseFeatures) };
    },
    merges,
    placing,
    comparing,

    /** Puts parts on the robot, as the user sees it after a sync. */
    place: Effect.fn("place")(function* (...parts: ReadonlyArray<CadPlacedPart>) {
      const { workspaceId, ...tab } = on;
      const robot = yield* readPieces({ bridge, accountId, tab: { ...tab, workspaceId } });
      placing.robot = robot;
      placing.robotAt = robot.microversionId;
      const news = parts.map((one) =>
        one.part._tag === "draft"
          ? { ...one, part: { ...one.part, since: draft.placementSince ?? historySince } }
          : one.part.source.versionId !== null
            ? one
            : {
                ...one,
                part: {
                  ...one.part,
                  source: { ...one.part.source, microversionId: robot.microversionId },
                },
              },
      );
      placing.parts = [...placing.parts, ...news];
      placing.revision += 1;
    }),
    /** The copies on the robot in main that somebody placed, by the part, with how far along X they are. */
    robotInMain: () =>
      (onshape.main().robots[ROBOT] ?? []).map(({ partId, transform }) =>
        typeof transform === "function"
          ? partId
          : `${partId} at ${Math.round(transform[3]! * 1000)}`,
      ),
    change: (change: Change) => {
      draft = {
        ...draft,
        workingFeatures: change(draft.workingFeatures),
        revision: draft.revision + 1,
      };
    },
    /** The draft gets these names and colors, and no other change. */
    look: (...partLooks: ReadonlyArray<CadPartLook>) => {
      draft = { ...draft, partLooks, revision: draft.revision + 1 };
    },
    /** The draft gets a new value for a Variable Studio, and no other change. */
    changeVariable: (name = "width", expression = "50 mm", tab = SIZES) => {
      const elementId = OnshapeElementId.make(tab);
      const variableChanges = [...draft.variableChanges, { elementId, name, expression }];
      draft = { ...draft, variableChanges, revision: draft.revision + 1 };
    },
    undoVariable: () => {
      draft = { ...draft, variableChanges: [], revision: draft.revision + 1 };
    },
    /** Someone saves a working file that is no valid edit. The next read sets it aside and says so. */
    breakWorkingFile: () => {
      draft = { ...draft, workingFilesProblem: "It is not valid JSON." };
    },
    sync: () => importMain(draft.revision + 1),
    /** Another Part Studio, in another document, takes the place of the copy. */
    importElsewhere: () => {
      place = "elsewhere";
      importMain(draft.revision + 1);
    },
    /** The same tab in another workspace of the document, opened as a new copy. */
    importWorkspace: (workspaceId: OnshapeWorkspaceId) => {
      const { microversion: microversionId, studio } = onshape.workspace(workspaceId)!;
      const source = { ...draft.manifest!.source, workspaceId, microversionId };
      draft = {
        ...draft,
        manifest: { ...draft.manifest!, source },
        baseFeatures: studio.features,
        workingFeatures: studio.features,
        revision: draft.revision + 1,
      };
    },
    /** As an older version saved it. */
    forgetBar: () => {
      const { isRolledToEnd: _, ...manifest } = draft.manifest!;
      draft = { ...draft, manifest };
    },
    /** The draft becomes a part that was started here, with these features. */
    startPart: (workingFeatures: ReadonlyArray<OnshapeFeature>) => {
      const revision = draft.revision + 1;
      draft = { ...draft, manifest: null, baseFeatures: [], workingFeatures, revision };
    },
    /** A sync after someone saved another tab of the document. The mirror then keeps the edits. */
    syncOtherTab: () => {
      const { onshape: target } = places[place];
      target.edit(target.mainId, "saves another tab", (features) => features);
      const { workingFeatures } = draft;
      importMain(draft.revision + 1);
      draft = { ...draft, workingFeatures };
    },
    /** The app is updated to another version of the API: all that is saved is from the one before. */
    updateApp: Effect.gen(function* () {
      yield* stop;
      onshape.events.push("Weaver: is updated");
      const older = (text: string) => text.replaceAll('"apiVersion":"v17"', '"apiVersion":"v16"');
      if (NodeFS.existsSync(file))
        NodeFS.writeFileSync(file, older(NodeFS.readFileSync(file, "utf8")));
      draft = { ...draft, manifest: draft.manifest && { ...draft.manifest, apiVersion: "v16" } };
      yield* start;
    }),
    /** What an older version saved of the batch was not the same. */
    rewriteSaved: (change: (text: string) => string) =>
      Effect.gen(function* () {
        yield* stop;
        onshape.events.push("Weaver: starts with what an older version saved");
        NodeFS.writeFileSync(file, change(NodeFS.readFileSync(file, "utf8")));
        yield* start;
      }),
    /** The user pastes the link of one of the two Part Studios. */
    setTarget: (url: keyof typeof places, revision = draft.revision) =>
      Effect.suspend(() => {
        click(`Send, with the link of the Part Studio ${url}`);
        return batches().setTarget({ threadId, revision, url: linkOf(url) });
      }),
    /** A sync that reads a list without ids, and so does not see what others pointed elsewhere. */
    syncKeepingIds: () => {
      const { baseFeatures } = draft;
      importMain(draft.revision + 1);
      draft = { ...draft, baseFeatures, workingFeatures: baseFeatures };
    },
    /** A sync to a newer version that has the ids, and keeps the draft made without those of `featureId`. */
    syncLate: (featureId: string) => {
      const { baseFeatures: known, workingFeatures } = draft;
      const unseenReferences = referencesWithoutIds(
        known.filter((one) => one.featureId === featureId),
      );
      const manifest = importMain(draft.revision + 1);
      const baseFeatures = withIdsFrom(draft.baseFeatures, known);
      draft = {
        ...draft,
        baseFeatures,
        workingFeatures,
        manifest: { ...manifest, unseenReferences },
      };
    },
    /** As if the last sync had read a list without ids, and could fill in all but those of `only`. */
    forgetIds: (only?: string) => {
      const baseFeatures = draft.baseFeatures.map((one) =>
        only !== undefined && one.featureId !== only
          ? one
          : decodeFeature(
              JSON.parse(
                JSON.stringify(one).replaceAll(
                  /"deterministicIds":\[[^\]]*\]/g,
                  '"deterministicIds":[]',
                ),
              ),
            ),
      );
      draft = { ...draft, baseFeatures, workingFeatures: baseFeatures };
    },
    /** Some time later, when no lost request can still be on its way. */
    apply: Effect.suspend(() => {
      click("Apply");
      ahead += 60_000;
      const { parts, revision } = placing;
      return batches().apply({
        threadId,
        revision: draft.revision,
        ...(parts.length > 0 && { placing: { on, revision } }),
      });
    }),
    continueSend: (resumeSend: CadBatchId) =>
      Effect.suspend(() => {
        click("Continue");
        ahead += 60_000;
        return batches().apply({ threadId, revision: draft.revision, resumeSend });
      }),
    /** The one button: sends, and merges if there is nothing to decide. */
    sendAll: Effect.suspend(() => {
      click("Send");
      // One yes, for one merge.
      clicks.merge += 1;
      ahead += 60_000;
      const { parts, revision } = placing;
      return batches().apply({
        threadId,
        revision: draft.revision,
        mergesWhenClean: true,
        ...(parts.length > 0 && { placing: { on, revision } }),
      });
    }),
    queueAfter: (queueAfter: CadBatchId, revision = draft.revision) =>
      Effect.suspend(() => {
        clicks.merge += 1;
        return batches().apply({ threadId, revision, mergesWhenClean: true, queueAfter });
      }),
    stopSend: Effect.gen(function* () {
      const { batchId } = (yield* read)!;
      return yield* batches().stopSend({ threadId, batchId });
    }),
    on,
    openedTabs,
    opening,
    closePart: () => void (isPartOpen = false),
    /** The user opens the part of `importMain` in another window. */
    openPart: () => {
      isPartOpen = true;
      importMain(draft.revision + 1);
    },
    isPartOpen: () => isPartOpen,
    /** Send with new parts on the robot, and no part of its document open. */
    sendPlaces: (closes?: number) =>
      batches().apply({
        threadId,
        placing: { on, revision: placing.revision },
        ...(closes !== undefined && { closes }),
      }),
    applyWith: (placing: CadApplyInput["placing"]) =>
      batches().apply({ threadId, revision: draft.revision, ...(placing && { placing }) }),
    applyAtOnce: Effect.suspend(() => {
      click("Apply");
      return batches().apply({ threadId, revision: draft.revision });
    }),
    passTime: (millis: number) => void (ahead += millis),
    applyRevision: (revision: number) => batches().apply({ threadId, revision }),
    /** The one button the panel shows: Merge when ready, otherwise Check what happened. */
    merge: Effect.gen(function* () {
      const batch = (yield* read)!;
      const { batchId, checkedBranch, state } = batch;
      const isOpen =
        state._tag === "merged-unverified" ||
        (state._tag === "interrupted" && state.during === "merging");
      if (isOpen) {
        click("Check what happened");
        return yield* batches().checkMerge({ threadId, batchId });
      }
      click("Merge");
      clicks.merge += 1;
      ahead += 60_000;
      return yield* batches().merge({
        threadId,
        batchId,
        checkedBranch: checkedBranch ?? onshape.main().microversion,
      });
    }),
    mergeAtOnce: Effect.gen(function* () {
      const { batchId, checkedBranch } = (yield* read)!;
      click("Merge");
      clicks.merge += 1;
      return yield* batches().merge({ threadId, batchId, checkedBranch: checkedBranch! });
    }),
    /** Clicks made on an old view of the batch. */
    tryMerge: (batchId: CadBatchId) =>
      batches().merge({ threadId, batchId, checkedBranch: onshape.main().microversion }),
    mergeSeen: ({ batchId, checkedBranch }: CadBatch) =>
      batches().merge({ threadId, batchId, checkedBranch: checkedBranch! }),
    checkSeen: ({ batchId }: CadBatch) => batches().checkMerge({ threadId, batchId }),
    discardSeen: ({ batchId, state, ...seen }: CadBatch) =>
      batches().discard({ threadId, batchId, seen: { ...seen, state: state._tag } }),
    discard: Effect.gen(function* () {
      click("Discard");
      clicks.discard += 1;
      const { batchId, state, ...seen } = (yield* read)!;
      return yield* batches().discard({ threadId, batchId, seen: { ...seen, state: state._tag } });
    }),
    restart: Effect.gen(function* () {
      yield* stop;
      savesLeft = Number.POSITIVE_INFINITY;
      onshape.events.push("Weaver: restarts");
      yield* start;
    }),
    /** Waits for the refresh and cleanup after a merge. They hold the lock this refused click needs. */
    refreshed: Effect.gen(function* () {
      yield* Queue.take(syncs);
      const { batchId } = (yield* read)!;
      yield* Effect.exit(
        batches().checkMerge({ threadId, batchId: CadBatchId.make(`not ${batchId}`) }),
      );
    }),
    clicks: () => clicks,
    /** The rebuilt shape the panel would show. */
    shape: () => shape,
    displayedModel: () => shape && displayedModel,
    shapesSaved,
    looksShown,
    /** What someone else does before a sync reads main, such as the one after a merge was checked. */
    resumed: () => resumed,
    resumedShapes: () => resumedShapes,
    robotStatus: (next: Stream.Stream<CadAssemblyStatus | null>) => {
      robotStatus = next;
    },
    pauseImport: (until: Effect.Effect<void>) => {
      beforeImport = until;
    },
    pauseDrawing: (until: Effect.Effect<void>) => {
      settling = until;
    },
    beforeSync: (act: () => void) => {
      beforeSyncReads = act;
    },
    /** Which feature made each face of the saved shape, as far as it is known. */
    faceMakers: () => faceMakers,
    failKeeping: () => void (failKeeping = true),
    breakModels: (how: "fail" | "die" | false) => {
      modelsFail = how;
    },
    saves: () => saves,
    latest: Stream.suspend(() => batches().latest({ threadId })),
    /** What the panel is told, as it is told. */
    told: Effect.suspend(() => {
      const heard: Array<CadBatch> = [];
      return batches()
        .latest({ threadId })
        .pipe(
          Stream.runForEach((batch) =>
            Effect.sync(() => {
              if (batch !== null) heard.push(batch);
            }),
          ),
          Effect.forkScoped,
          Effect.as(heard),
        );
    }),
    duringPreviewLookup: (change: () => void) =>
      Effect.gen(function* () {
        const looking = yield* Deferred.make<void>();
        onPreviewLookup = Deferred.succeed(looking, undefined).pipe(Effect.asVoid);
        yield* batches().betweenActions(
          threadId,
          Deferred.await(looking).pipe(Effect.andThen(Effect.sync(change))),
        );
      }),
    trackPreviewLookups: (record: () => void) => {
      onPreviewLookup = Effect.sync(record);
    },
    /** The save of a check right before it moves the rollback bar for the first time. */
    holdBarSave: (wait: Effect.Effect<void>) => {
      beforeSave = (to, from) => {
        const isIt =
          to.includes("cad-previews") &&
          JSON.parse(NodeFS.readFileSync(from, "utf8")).movedRollbackBar === true;
        if (!isIt) return Effect.succeed(false);
        beforeSave = () => Effect.succeed(false);
        return Effect.as(wait, false);
      };
    },
    holdSave: (preview: boolean, wait: Effect.Effect<void>, fail = false) => {
      beforeSave = (to) => {
        if (preview ? !to.includes("cad-previews") : to !== file) return Effect.succeed(false);
        beforeSave = () => Effect.succeed(false);
        return wait.pipe(Effect.as(fail));
      };
    },
    failSavesAfter: Effect.fn("failSavesAfter")(function* (count: number) {
      saveFailed = yield* Deferred.make<void>();
      goodSavesLeft = count;
      return Deferred.await(saveFailed);
    }),
    allowSaves: Effect.sync(() => {
      goodSavesLeft = Number.POSITIVE_INFINITY;
    }),
    dieAfterSave: Effect.fn("dieAfterSave")(function* (count: number) {
      died = yield* Deferred.make<void>();
      savesLeft = count;
      return Deferred.await(died);
    }),
  };
});
type World = Effect.Success<ReturnType<typeof startWorld>>;

/** How far this file's clock runs ahead, so that nobody has to wait. */
let ahead = 0;
const withClockAhead = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const millis = () => clock.currentTimeMillisUnsafe() + ahead;
    const faster: Clock.Clock = {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      sleep: (duration) => clock.sleep(duration),
    };
    return yield* Effect.provideService(effect, Clock.Clock, faster);
  });

/** True for every scenario, whatever else happens in it. */
const checkInvariants = (world: World) => {
  const { onshape, elsewhere, clicks } = world;
  const calls = [...onshape.calls, ...elsewhere.calls];
  const intoMain = calls.filter(
    (call) => isTableWrite(call) && call.path.includes(onshape.main().id),
  );
  assert.deepEqual(intoMain, [], "V6: a table was written in main");
  const merges = calls.filter(isMerge).length;
  assert.isAtMost(merges, clicks().merge, "M7: merged without a click");
  if (clicks().merge + clicks().discard === 0) {
    assert.isFalse(
      calls.some((call) => isDeleteBranch(call) && !world.previewDeletes.has(call)),
      "M7: discarded without a click",
    );
  }
  // In both together, because a part belongs to one Part Studio.
  const names = [onshape, elsewhere].flatMap((each) => summary(each.main().studio.features));
  assert.strictEqual(new Set(names).size, names.length, "R9: a feature landed twice");
  assert.isTrue(
    calls.every((call) => call.accountId !== undefined && world.accounts.has(call.accountId)),
    "M9: a call went out without the account",
  );
};

const scenario = <E>(
  title: string,
  run: (world: World) => Effect.Effect<void, E, Scope.Scope>,
  initial?: ReadonlyArray<OnshapeFeature>,
  prepare: (onshape: World["onshape"]) => void = () => undefined,
) =>
  it.live(title, () =>
    Effect.gen(function* () {
      const world = yield* startWorld(initial);
      prepare(world.onshape);
      world.sync();
      const exit = yield* Effect.exit(
        Effect.andThen(
          run(world),
          Effect.sync(() => checkInvariants(world)),
        ),
      );
      const batch = yield* Effect.exit(world.read);
      report.push(
        `## ${title}`,
        "",
        `**${Exit.isSuccess(exit) ? "PASS" : "FAIL"}**`,
        "",
        ...world.onshape.events.map((event, index) => `${index + 1}. ${event}`),
        "",
        `- Batch: ${Exit.isSuccess(batch) ? (batch.value ? `\`${describeState(batch.value.state)}\`` : "none") : "unreadable"}`,
        `- Main: ${summary(world.onshape.main().studio.features).join(" / ")}`,
        `- Branches left: ${world.onshape.branches().length}`,
        "",
      );
      yield* exit;
    }).pipe(
      withClockAhead,
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-cad-batches-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

/** Onshape says 200, changes nothing, and shows its features as they were. */
const answersUnchanged = ({ onshape }: World) => updateAnswer(onshape.main().studio.features);

const reasonOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => (isRequestError(error) ? error.reason : String(error))),
  );
const never = Effect.never as Effect.Effect<void>;

const applyAndSettle = Effect.fn("applyAndSettle")(function* (world: World) {
  yield* world.apply;
  return yield* world.settled;
});
const applyAndMerge = Effect.fn("applyAndMerge")(function* (world: World) {
  yield* world.apply;
  const ready = yield* world.settled;
  assert.strictEqual(ready.state._tag, "ready-to-merge", describeState(ready.state));
  yield* world.merge;
  const merged = yield* world.landed;
  yield* world.refreshed;
  return merged;
});

// The plain path

for (const [title, change] of [
  [
    "a parameter twice",
    (features) =>
      features.map((one) =>
        one.featureId === "Boss"
          ? decodeFeature({
              ...one,
              parameters: [...(one.parameters as Array<Schema.Json>), quantity("depth", "9 mm")],
            })
          : one,
      ),
  ],
  ["the id of Onshape's own plane", addLast(extrude("Top", "Tooling", "Sketch", "1 mm"))],
] as ReadonlyArray<readonly [string, Change]>) {
  scenario(`R15 an old draft has ${title}, so the card and the send would differ`, (world) =>
    Effect.gen(function* () {
      const calls = world.onshape.calls.length;
      world.change(all(setValue("Fillet", "radius", "4 mm"), change));
      assert.strictEqual(yield* reasonOf(world.apply), "invalid-edit");
      assert.strictEqual(world.onshape.calls.length, calls);
    }),
  );

  scenario(
    `R15 an older version has sent a draft with ${title}, and it is ready to merge`,
    (world) =>
      Effect.gen(function* () {
        world.change(setValue("Fillet", "radius", "4 mm"));
        yield* world.apply;
        yield* world.settled;
        const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
        const workingFeatures = change(world.draft().workingFeatures);
        NodeFS.writeFileSync(world.file, JSON.stringify({ ...saved, workingFeatures }));
        yield* world.restart;
        assert.strictEqual(yield* reasonOf(world.merge), "invalid-edit");
        assert.strictEqual(world.onshape.calls.filter(isMerge).length, 0);
        assert.strictEqual((yield* world.discard).state._tag, "discarded");
      }),
  );
}

scenario("M8 a part started here is refused before anything is saved or sent", (world) =>
  Effect.gen(function* () {
    world.startPart(plate);
    assert.strictEqual(yield* reasonOf(world.apply), "not-in-onshape");
    assert.isNull(yield* world.read);
    assert.strictEqual(world.saves(), 0);
    assert.deepEqual(world.onshape.calls, []);
  }),
);

scenario("M7 a finished batch stays as it was when a new part takes the draft's place", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const ready = yield* world.settled;
    world.startPart(plate);
    const calls = world.onshape.calls.length;
    assert.strictEqual(yield* reasonOf(world.apply), "not-in-onshape");
    assert.deepEqual(yield* world.read, ready);
    assert.strictEqual(world.onshape.calls.length, calls);
    yield* world.discard;
    assert.deepEqual(world.onshape.branches(), []);
  }),
);

scenario("L6 L7 R7 every kind of change reaches main in the draft's order", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    const { state } = yield* applyAndMerge(world);
    assert.strictEqual(state._tag, "merged", describeState(state));
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
    const features = onshape.main().studio.features;
    const pocket = features.find(({ name }) => name === "Pocket")!;
    const picks = JSON.stringify(valueOf(features.at(-1), "entities"));
    assert.include(picks, pocket.featureId);
    assert.notInclude(JSON.stringify(features), "qCompressed", "L7: a pick was frozen");
    assert.strictEqual(onshape.branches().length, 0);
    assert.deepEqual(world.draft().baseFeatures, onshape.readMain());
  }),
);

scenario("L7 a compressed pick keeps the ids it needs", (world) =>
  Effect.gen(function* () {
    world.change(
      addLast(
        feature("new-chamfer", "chamfer", "Chamfer", [
          {
            parameterId: "entities",
            queries: [
              { queryString: 'query=qCompressed(1.0,"%B5",id);', deterministicIds: ["KIFB"] },
            ],
          },
          quantity("width", "1 mm"),
        ]),
      ),
    );
    yield* world.apply;
    yield* world.settled;
    const sent = world.onshape.calls.find(isAdd)!;
    assert.include(JSON.stringify(sent), "KIFB");
  }),
);

// Main moved before Apply

scenario("L1 both changed the same field since the sync", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.edit(
      world.onshape.mainId,
      "fillet radius to 6 mm",
      setValue("Fillet", "radius", "6 mm"),
    );
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "conflicted");
    if (state._tag !== "conflicted") return;
    assert.strictEqual(state.conflicts.length, 1);
    assert.include(state.conflicts[0], {
      _tag: "same-field",
      name: "Fillet 1",
      field: "radius",
    });
    assert.isFalse(world.onshape.calls.some((call) => isUpdate(call) || isMerge(call)));
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  }),
);

for (const [title, local, main, deletedBy] of [
  [
    "main deleted a feature the draft edits",
    setValue("Boss", "depth", "8 mm"),
    remove("Boss"),
    "main",
  ],
  [
    "the draft deletes a feature main edited",
    remove("Boss"),
    setValue("Boss", "depth", "8 mm"),
    "local",
  ],
] as const) {
  scenario(`L2 ${title}`, (world) =>
    Effect.gen(function* () {
      world.change(local);
      world.onshape.edit(world.onshape.mainId, title, main);
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(state, {
        _tag: "conflicted",
        conflicts: [
          { _tag: "edit-versus-delete", featureId: plate[4]!.featureId, name: "Boss", deletedBy },
        ],
      });
    }),
  );
}

scenario("L3 a different field of the same feature survives", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.edit(
      onshape.mainId,
      "turns tangent propagation off",
      setFlag("Fillet", "tangentPropagation", false),
    );
    yield* applyAndMerge(world);
    const merged = onshape.main().studio.features.find(({ featureId }) => featureId === "Fillet");
    assert.strictEqual(valueOf(merged, "radius"), "4 mm");
    assert.strictEqual(valueOf(merged, "tangentPropagation"), false);
  }),
);

scenario("L1 both made the same change, so there is no conflict and nothing to send", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.edit(onshape.mainId, "the same edit", setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge");
    assert.isFalse(onshape.calls.some(isUpdate));
  }),
);

// Main moves later

scenario("M2 M7 main moves after the check, so Merge rechecks and waits for a new click", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.edit(onshape.mainId, "fillet radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
    yield* world.merge;
    const again = yield* world.settled;
    assert.strictEqual(again.state._tag, "ready-to-merge");
    assert.isFalse(onshape.calls.some(isMerge));
    yield* world.merge;
    const { state } = yield* world.landed;
    yield* world.refreshed;
    assert.strictEqual(state._tag, "merged");
    assert.deepEqual(
      summary(onshape.main().studio.features),
      everyKindInMain.map((line) => line.replace("Fillet 1 3 mm", "Fillet 1 6 mm")),
    );
    assert.strictEqual(onshape.branches().length, 0, "the replaced branch stayed behind");
  }),
);

scenario("M2 L1 main moves after the check into a conflict", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.edit(onshape.mainId, "fillet radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
    yield* world.merge;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "conflicted");
    assert.isFalse(onshape.calls.some(isMerge));
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("a merge tells the assembly what the part looked like on the branch", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    assert.deepEqual(world.placing.expectedShapes, []);
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    const { microversion } = world.onshape.main();
    assert.deepEqual(world.placing.expectedShapes, [[microversion, "what Onshape rebuilt"]]);
  }),
);
scenario("a merge says nothing of a main that somebody has changed since", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.edit(onshape.mainId, "a teammate", setValue("Boss", "depth", "9 mm")),
      ),
    });
    yield* applyAndMerge(world);
    assert.deepEqual(world.placing.expectedShapes, []);
  }),
);

scenario("M3 main moves between the last check and the merge, and the user is told", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() =>
        onshape.edit(
          onshape.mainId,
          "fillet radius to 6 mm, just in time",
          setValue("Fillet", "radius", "6 mm"),
        ),
      ),
    });
    const { state, checkedAgainst } = yield* applyAndMerge(world);
    assert.strictEqual(state._tag, "merged");
    if (state._tag !== "merged") return;
    assert.notStrictEqual(state.mergedInto, checkedAgainst);
    assert.strictEqual(onshape.branches().length, 1, "the only clean copy of the batch is gone");
    yield* world.discard;
    assert.strictEqual((yield* world.read)!.state._tag, "merged");
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("M3 R3 the same race leaves main with a broken feature", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(fillet("new-fillet", "Boss fillet", "Boss", "1 mm")));
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() => onshape.edit(onshape.mainId, "deletes Boss", remove("Boss"))),
    });
    const { state } = yield* applyAndMerge(world);
    assert.strictEqual(state._tag, "merged-broken");
    if (state._tag !== "merged-broken") return;
    assert.include(state.problems[0], {
      name: "Boss fillet",
      status: "ERROR",
      brokenBefore: false,
      operationIndex: 0,
      reason: "Extrude no selected region",
      parameterId: "entities",
    });
  }),
);

// Rebuilds

scenario("M1 R2 L5 a failed rebuild behind a 200 cannot be merged, and the draft stays", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(remove("Sketch"));
    const before = onshape.main();
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
    assert.deepEqual(
      state.failure.problems.map(({ name, operationIndex }) => [name, operationIndex]),
      [
        ["Extrude 1", null],
        ["Boss", null],
        // Only a consequence of the first.
        ["Fillet 1", null],
      ],
    );
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
    assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
    assert.strictEqual(onshape.calls.filter(isAskWhy).length, 1, "one call explains every failure");
    const { workingFeatures, revision } = world.draft();
    yield* world.discard;
    assert.deepEqual(onshape.main(), before);
    assert.deepEqual(world.draft().workingFeatures, workingFeatures);
    assert.strictEqual(world.draft().revision, revision);
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

const twoPicks = (id: string, name: string) =>
  feature(id, "fillet", name, [
    {
      btType: "BTMParameterQueryList-148",
      parameterId: "entities",
      queries: [
        { queryString: 'query=qCreatedBy(makeId("Boss"), EntityType.EDGE);' },
        { queryString: "query=qNthElement(qEverything(EntityType.EDGE), 7);" },
      ],
    },
    quantity("radius", "1 mm"),
  ]);
const lostPick = {
  reason: "Onshape cannot find something this feature is attached to.",
  parameterId: "entities",
  brokenBefore: false,
};

scenario("R15 a new feature loses one of its two picks, and the rest is still sent", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        addLast(twoPicks("new-two", "Two edges")),
        addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")),
      ),
    );
    onshape.removeGeometry("qNthElement");
    yield* world.apply;
    const { state } = yield* world.settled;
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
    assert.strictEqual(state.failure.problems.length, 1);
    assert.include(state.failure.problems[0], { ...lostPick, name: "Two edges", status: "ERROR" });
    assert.strictEqual(onshape.calls.filter(isAdd).length, 2);
    assert.isFalse(onshape.calls.some(isAskWhy));
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  }),
);

for (const comesBack of [true, false]) {
  scenario(
    `R15 a chamfer replaces a fillet, and its edge ${comesBack ? "comes back" : "stays gone"} with the delete`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(all(addLast(twoPicks("new-two", "Chamfer")), remove("Fillet")));
        onshape.removeGeometry("qNthElement");
        onshape.interfere({
          on: isDeleteFeature,
          after: Effect.sync(() => {
            if (comesBack) onshape.restoreGeometry("qNthElement");
          }),
        });
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.strictEqual(state._tag, comesBack ? "ready-to-merge" : "failed");
        if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return;
        assert.include(state.failure.problems[0], {
          ...lostPick,
          name: "Chamfer",
          status: "ERROR",
        });
      }),
  );
}

const resizeTwo = setValue("Two", "radius", "2 mm");
const pickInstead =
  (query: string): Change =>
  (features) =>
    features.map((one) =>
      one.featureId === "Two"
        ? withParameter(one, "entities", { queries: [{ queryString: query }] })
        : one,
    );
const editedPicks: ReadonlyArray<{
  readonly title: string;
  readonly change: Change;
  /** Before the draft was synced, so main had already lost it. */
  readonly goneInMain?: string;
  readonly gone?: string;
  readonly isLost: boolean;
}> = [
  { title: "one of its two picks is gone", change: resizeTwo, gone: "qNthElement", isLost: true },
  {
    title: "main had already lost it",
    change: resizeTwo,
    goneInMain: "qNthElement",
    isLost: false,
  },
  {
    title: "main had lost one, and now the other goes too",
    change: resizeTwo,
    goneInMain: "qNthElement",
    gone: "Boss",
    isLost: true,
  },
  {
    title: "the draft picks what is not there",
    change: pickInstead("query=qNothing();"),
    gone: "qNothing",
    isLost: true,
  },
  {
    title: "the draft picks what is not there, where main had lost one",
    change: pickInstead("query=qNothing();"),
    goneInMain: "Boss",
    gone: "qNothing",
    isLost: true,
  },
  {
    title: "it is suppressed",
    change: (features) =>
      features.map((one) => (one.featureId === "Two" ? { ...one, suppressed: true } : one)),
    gone: "qNthElement",
    isLost: false,
  },
];
for (const { title, change, goneInMain, gone, isLost } of editedPicks) {
  scenario(
    `R15 an edited feature, and ${title}`,
    (world) =>
      Effect.gen(function* () {
        world.change(change);
        if (gone !== undefined) world.onshape.removeGeometry(gone);
        yield* world.apply;
        const { state } = yield* world.settled;
        if (!isLost) {
          return assert.deepEqual(state, READY);
        }
        if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") {
          return assert.fail(describeState(state));
        }
        assert.strictEqual(state.failure.problems.length, 1);
        assert.include(state.failure.problems[0], {
          ...lostPick,
          name: "Two edges",
          operationIndex: 0,
        });
      }),
    [...plate, twoPicks("Two", "Two edges")],
    (onshape) => {
      if (goneInMain !== undefined) onshape.removeGeometry(goneInMain, { inMain: true });
    },
  );
}

/** A sketch keeps a pick without a query. Everything else gets a query for it. */
const drawn = (ids: ReadonlyArray<string>, name = "On a face") =>
  feature("Drawn", "newSketch", name, [
    { parameterId: "projected", queries: [{ queryString: "", deterministicIds: ids }] },
  ]);
const twoLists = (first: string, second: string) =>
  feature("Two", "fillet", "Two edges", [
    { parameterId: "entities", queries: [{ queryString: `query=${first};` }] },
    { parameterId: "faces", queries: [{ queryString: `query=${second};` }] },
    quantity("radius", "1 mm"),
  ]);
const swapPicks: Change = (features) =>
  features.map((one) =>
    one.featureId === "Two"
      ? decodeFeature(
          JSON.parse(JSON.stringify(one), (key, value: unknown) =>
            key === "queries" && Array.isArray(value) ? value.toReversed() : value,
          ),
        )
      : one,
  );

for (const { title, start, change, prepare, isLost } of [
  {
    title: "the draft fills in an empty pick, and that geometry goes",
    start: drawn([]),
    change: (features) =>
      features.map((one) => (one.featureId === "Drawn" ? drawn(["JB"], "Renamed") : one)),
    prepare: ({ onshape }) => onshape.removeGeometry("JB"),
    isLost: true,
  },
  {
    title: "it is built again after main lost a pick while it was suppressed",
    start: { ...twoPicks("Two", "Two edges"), suppressed: true },
    change: (features) =>
      features.map((one) => (one.featureId === "Two" ? { ...one, suppressed: false } : one)),
    prepare: ({ onshape }) => onshape.removeGeometry("qNthElement", { inMain: true }),
    isLost: true,
  },
  {
    title: "a pick main had lost moves up in its list",
    start: twoPicks("Two", "Two edges"),
    change: all(swapPicks, resizeTwo),
    prepare: ({ onshape }) => onshape.removeGeometry("qNthElement", { inMain: true }),
    isLost: false,
  },
  {
    title: "the draft was synced before main lost the pick",
    start: twoPicks("Two", "Two edges"),
    change: resizeTwo,
    prepare: ({ onshape }) =>
      onshape.interfere({
        on: isUpdate,
        before: Effect.sync(() => onshape.removeGeometry("qNthElement", { inMain: true })),
      }),
    isLost: false,
  },
  {
    title: "its answer and the list each leave out another pick",
    start: twoLists("qNthElement", "qLargest"),
    change: resizeTwo,
    prepare: ({ onshape }) =>
      onshape.interfere({
        on: isUpdate,
        before: Effect.sync(() => onshape.removeGeometry("qNthElement")),
        after: Effect.sync(() => {
          onshape.restoreGeometry("qNthElement");
          onshape.removeGeometry("qLargest");
        }),
      }),
    isLost: false,
  },
  {
    title: "it already failed before for another reason",
    start: twoPicks("Two", "Two edges"),
    change: resizeTwo,
    prepare: ({ onshape }) => onshape.removeGeometry("qNthElement"),
    isLost: true,
  },
] satisfies ReadonlyArray<{
  readonly title: string;
  readonly start: OnshapeFeature;
  readonly change: Change;
  readonly prepare: (world: World) => void;
  readonly isLost: boolean;
}>) {
  const isFailing = title.startsWith("it already failed");
  scenario(
    `R15 an edited feature: ${title}`,
    (world) =>
      Effect.gen(function* () {
        // What the draft was synced from, before anything goes.
        if (title.includes("while it was suppressed") || title.includes("moves up")) {
          prepare(world);
          world.sync();
          world.change(change);
        } else {
          world.change(change);
          prepare(world);
        }
        yield* world.apply;
        const { state } = yield* world.settled;
        if (!isLost) return assert.deepEqual(state, READY);
        if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") {
          return assert.fail(describeState(state));
        }
        assert.include(state.failure.problems[0], {
          reason: lostPick.reason,
          operationIndex: 0,
          brokenBefore: false,
        });
      }),
    [...plate, start],
    (onshape) => {
      if (isFailing) onshape.forceState("Two edges", "ERROR");
    },
  );
}

/** Every line lies somewhere else. `index` is the number an agent leaves on a copy. */
const line = (entityId: string, index: number) => ({
  btType: "BTMSketchCurveSegment-155",
  entityId,
  index,
  geometry: { btType: "BTCurveGeometryLine-117", pntX: entityId.charCodeAt(0) / 1000 },
});
type Lines = ReadonlyArray<ReturnType<typeof line>>;
const horizontal = { btType: "BTMSketchConstraint-2", constraintType: "HORIZONTAL" };
const outline = (lines: Lines, featureId = "Outline", name = "Outline") =>
  decodeFeature({
    ...feature(featureId, "newSketch", name, []),
    entities: lines,
    constraints: lines.map(({ entityId, index }) => ({
      ...horizontal,
      entityId: `h-${entityId}`,
      index,
    })),
  });
const draw =
  (...lines: Lines): Change =>
  (features) =>
    features.map((one) =>
      one.featureId === "Outline"
        ? decodeFeature({ ...one, ...Struct.pick(outline(lines), ["entities", "constraints"]) })
        : one,
    );
const [a, b, c, d] = [line("a", 1), line("b", 2), line("c", 3), line("d", 4)];
const entityIdsIn = (features: ReadonlyArray<OnshapeFeature>) =>
  features
    .filter(({ name }) => name === "Outline")
    .flatMap(({ entities }) => (entities as unknown as Lines).map(({ entityId }) => entityId));

for (const [title, lines] of [
  ["copies a line with its number", [a, b, c, d, line("e", 1)]],
  ["inserts a line in front of the others", [line("e", 9), a, b, c, d]],
  ["removes a line in the middle", [a, c, d]],
] as const) {
  scenario(
    `U1 an agent ${title}, and Onshape counts the lines anew`,
    (world) =>
      Effect.gen(function* () {
        const wanted = lines.map(({ entityId }) => entityId);
        world.change(draw(...lines));
        const { state } = yield* applyAndMerge(world);
        assert.strictEqual(state._tag, "merged");
        assert.deepEqual(entityIdsIn(world.onshape.main().studio.features), wanted);
        assert.deepEqual(entityIdsIn(world.draft().workingFeatures), wanted);
        assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");
      }),
    [...plate, outline([a, b, c, d])],
  );
}

for (const [title, storedLines] of [
  ["in another order", [b, a, line("e", 3)]],
  ["without one of them", [a, b]],
] as const) {
  scenario(`R1 Onshape stores the lines of a new sketch ${title}`, (world) =>
    Effect.gen(function* () {
      const name = "New outline";
      world.onshape.storeAs(name, (usual) => ({
        ...outline(storedLines, usual.featureId, name),
      }));
      world.change(addLast(outline([a, b, line("e", 1)], "new-outline", name)));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.include(describeState(state), '"reason":"unexpected-result"');
    }),
  );
}

for (const [title, lines] of [
  ["swaps two lines", [b, a, c, d]],
  ["removes a line", [a, b, c]],
] as const) {
  scenario(
    `M4 someone ${title} on the branch while the check waits`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(setValue("Fillet", "radius", "4 mm"));
        onshape.interfere({ on: isListRead, fail: limited });
        yield* world.apply;
        const { branchWorkspaceId } = yield* world.settled;
        onshape.edit(branchWorkspaceId!, title, draw(...lines));
        yield* world.apply;
        const text = describeState((yield* world.settled).state);
        assert.include(text, '"reason":"branch-changed"');
        assert.include(text, '"field":"entities"', "not only another version");
      }),
    [...plate, outline([a, b, c, d])],
  );
}

scenario(
  "L1 U1 someone adds the same line in main, where it has another number",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const withLine = (index: number) => draw(a, b, c, d, line("e", index));
      world.change(all(withLine(1), setValue("Fillet", "radius", "4 mm")));
      onshape.edit(onshape.mainId, "adds the same line", withLine(5));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
      assert.strictEqual(onshape.calls.filter(isUpdate).length, 1);
    }),
  [...plate, outline([a, b, c, d])],
);

const suppress =
  (id: string, suppressed: boolean | undefined): Change =>
  (features) =>
    features.map((one) => {
      const { suppressed: _, ...rest } = one;
      if (one.featureId !== id) return one;
      return suppressed === undefined ? rest : { ...rest, suppressed };
    });
const renameFeature =
  (id: string, name: string): Change =>
  (features) =>
    features.map((one) => (one.featureId === id ? { ...one, name } : one));
const nameAndState = (features: ReadonlyArray<OnshapeFeature>, id: string) => {
  const found = features.find(({ featureId }) => featureId === id);
  return { name: found?.name, suppressed: found?.suppressed ?? false };
};

for (const [title, change, wanted] of [
  ["renames it", renameFeature("Fillet", "Rounded"), { name: "Rounded", suppressed: false }],
  ["suppresses it", suppress("Fillet", true), { name: "Fillet 1", suppressed: true }],
  [
    "renames it and changes a size",
    all(renameFeature("Fillet", "Rounded"), setValue("Fillet", "radius", "4 mm")),
    { name: "Rounded", suppressed: false },
  ],
  [
    "suppresses it and changes a size",
    all(suppress("Fillet", true), setValue("Fillet", "radius", "4 mm")),
    { name: "Fillet 1", suppressed: true },
  ],
] as const) {
  scenario(`R1 the draft has a feature that is in main already, and ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(change);
      const { state } = yield* applyAndMerge(world);
      assert.strictEqual(state._tag, "merged");
      assert.deepEqual(nameAndState(onshape.main().studio.features, "Fillet"), wanted);
      assert.deepEqual(nameAndState(world.draft().workingFeatures, "Fillet"), wanted);
      assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");
    }),
  );
}

for (const suppressed of [false, undefined]) {
  scenario(
    `R1 the draft turns a feature on again${suppressed === undefined ? " by leaving the field out" : ""}`,
    (world) =>
      Effect.gen(function* () {
        world.change(suppress("Fillet", suppressed));
        yield* applyAndMerge(world);
        const main = world.onshape.main().studio.features;
        assert.deepEqual(nameAndState(main, "Fillet"), { name: "Fillet 1", suppressed: false });
      }),
    suppress("Fillet", true)(plate),
  );
}

scenario(
  "R1 the draft moves a line of a sketch that is in main already",
  (world) =>
    Effect.gen(function* () {
      const moved = { ...b, geometry: { ...b.geometry, pntX: 0.5 } };
      world.change(draw(a, moved, c, d));
      yield* applyAndMerge(world);
      const main = JSON.stringify(world.onshape.main().studio.features);
      assert.include(main, '"pntX":0.5');
    }),
  [...plate, outline([a, b, c, d])],
);

scenario("M10 main's bar is before the last feature, and the draft deletes one above it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.setRollback(onshape.mainId, plate.length - 1);
    world.sync();
    world.change(remove("Fillet"));
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "rolled-back" },
    });
  }),
);

scenario("L6 a name that quotes a placeholder stays as the user wrote it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const name = 'Round "new-pocket"';
    world.change(
      all(
        addAfter("Sketch", extrude("new-pocket", "Pocket", "Sketch", "2 mm")),
        suppress("Fillet", true),
        renameFeature("Boss", name),
      ),
    );
    yield* applyAndMerge(world);
    const main = onshape.main().studio.features;
    assert.deepEqual(nameAndState(main, "Fillet"), { name: "Fillet 1", suppressed: true });
    assert.deepEqual(nameAndState(main, "Boss"), { name, suppressed: false });
  }),
);

scenario(
  "L1 U1 the draft and someone in main turn the same feature on again",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(suppress("Fillet", undefined), renameFeature("Boss", "Raised")));
      onshape.edit(onshape.mainId, "turns the fillet on", suppress("Fillet", false));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
  suppress("Fillet", true)(plate),
);

scenario("R9 the answer to a new name shows another feature, so it counts as lost", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(renameFeature("Fillet", "Rounded"));
    const feature = onshape.main().studio.features.find(({ featureId }) => featureId === "Boss");
    onshape.interfere({ on: isUpdate, answer: { status: 200, body: { feature } } });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
  }),
);

/** The same variable with another name for its feature, as an agent or Onshape itself may give it. */
const namedVariable = (id: string, name: string, value: string, given: string) => ({
  ...variable(id, name, value),
  name: given,
});
const TEMPLATE = "###name = #value";
const namesIn = (features: ReadonlyArray<OnshapeFeature>) => features.map(shownName);
const updateCalls = ({ onshape }: World) =>
  onshape.calls.filter(isUpdate).map(({ path }) => path.split("/features/")[1]);

scenario("R1 names with a # look in Onshape's list as they do in Weaver", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        addLast(variable("new-rib", "rib", "5 mm")),
        addLast(namedVariable("new-wall", "wall", "6 mm", "wall")),
        addLast(namedVariable("new-gap", "gap", "7 mm", "Gap for #10")),
        addLast(extrude("new-holes", "Holes for #10 and ##", "Sketch", "1 mm")),
        // It has a parameter of that name, but these are the user's words.
        addLast(extrude("new-depth", "Boss of #depth", "Sketch", "1 mm")),
        renameFeature("Boss", "#8 boss"),
      ),
    );
    const words = ["Gap for #10", "Holes for #10 and ##"];
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    // The first was sent by an older version, and not again.
    const old = ["?", "Sketch 1", "Extrude 1", "Fillet 1", "#8 boss"];
    const sizes = ["#rib = 5 mm", "#wall = 6 mm"];
    assert.deepEqual(onshape.namesShown(), [...old, ...sizes, ...words, "Boss of #depth"]);
    const inWeaver = namesIn(world.draft().workingFeatures).slice(4);
    assert.deepEqual(inWeaver, ["#8 boss", "#rib", "#wall", ...words, "Boss of #depth"]);
    assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");

    // Later sizes leave the names alone.
    const { featureId } = world.draft().workingFeatures.at(-1)!;
    world.change(setValue(featureId, "depth", "9 mm"));
    yield* applyAndMerge(world);
    assert.strictEqual(onshape.namesShown().at(-1), "Boss of #depth");
    assert.strictEqual(updateCalls(world).at(-1), "updates");
  }),
);

scenario("R1 a variable from an older version gets its name when it is sent again", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Vheight", "lengthValue", "35 mm"));
    yield* applyAndMerge(world);
    assert.strictEqual(world.onshape.namesShown()[0], "#height = 35 mm");
    assert.strictEqual(namesIn(world.draft().workingFeatures)[0], "#height");
    world.change(setValue("Vheight", "lengthValue", "36 mm"));
    yield* applyAndMerge(world);
    assert.deepEqual(updateCalls(world), ["featureid/Vheight", "updates"]);
  }),
);

const LABELS = [TEMPLATE, "Space = #value", "##10", "#name", "gap"];
scenario(
  "R1 names given to variables in Onshape stay as they are when a value changes",
  (world) =>
    Effect.gen(function* () {
      world.change((features) =>
        LABELS.reduce((list, _, at) => setValue(`V${at}`, "lengthValue", "9 mm")(list), features),
      );
      yield* applyAndMerge(world);
      assert.deepEqual(world.onshape.namesShown().slice(0, LABELS.length), [
        "#gap0 = 9 mm",
        "Space = 9 mm",
        "#10",
        "gap3",
        "gap",
      ]);
      assert.deepEqual(
        updateCalls(world),
        LABELS.map(() => "updates"),
      );
    }),
  [...LABELS.map((label, at) => namedVariable(`V${at}`, `gap${at}`, "2 mm", label)), ...plate],
);

scenario(
  "L1 a variable gets another name in the draft, and its feature another one in main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change((features) =>
        features.map((one) =>
          one.featureId === "Vgap" ? withParameter(one, "name", { value: "space" }) : one,
        ),
      );
      onshape.edit(onshape.mainId, "names it Clearance", renameFeature("Vgap", "Clearance"));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(onshape.namesShown()[0], "Clearance");
    }),
  [namedVariable("Vgap", "gap", "2 mm", TEMPLATE), ...plate],
);

scenario(
  "L1 L2 names that differ only in how many # they have are not the same",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(renameFeature("Boss", "Boss #"), remove("Pad")));
      const other = renameFeature("Pad", "Pad ##10");
      onshape.edit(onshape.mainId, "writes ##10", other);
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "conflicted");
      yield* world.discard;
      world.sync();
      world.change(renameFeature("Boss", "Boss #"));
      yield* applyAndMerge(world);
      assert.include(onshape.namesShown(), "Boss #");
    }),
  // In Onshape's list: "Boss ##", and "Pad #10" as an older version sent it.
  [
    ...plate.map((one) => (one.featureId === "Boss" ? { ...one, name: "Boss ####" } : one)),
    extrude("Pad", "Pad #10", "Sketch", "2 mm"),
  ],
);

scenario(
  "R1 a name that shows a parameter goes on doing so, also in a copy",
  (world) =>
    Effect.gen(function* () {
      world.change(
        all(
          suppress("Bore", true),
          setValue("Named", "depth", "3 mm"),
          addLast(extrude("new-copy", "Pad #depth, ##2", "Sketch", "4 mm")),
        ),
      );
      yield* applyAndMerge(world);
      const shown = world.onshape.namesShown().slice(-3);
      assert.deepEqual(shown, ["Bore ⌀8", "Pad 3 mm, #2", "Pad 4 mm, #2"]);
    }),
  [
    ...plate,
    feature("Bore", "hole", "#featureName", [
      { btType: "BTMParameterString-149", parameterId: "featureName", value: "Bore ⌀8" },
    ]),
    extrude("Named", "Pad #depth, ##2", "Sketch", "2 mm"),
  ],
);

scenario(
  "GO an older version sent names as they are, and this one checks and merges them",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(
        all(
          addLast(variable("new-rib", "rib", "5 mm")),
          addLast(extrude("new-bore", "Bore ##10", "Sketch", "1 mm")),
        ),
      );
      onshape.storeAs(TEMPLATE, (usual) => ({ ...usual, name: "#rib" }));
      onshape.storeAs("Bore ####10", (usual) => ({ ...usual, name: "Bore ##10" }));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(onshape.namesShown().slice(-2), ["?", "Bore #10"]);
    }),
);

scenario(
  "R1 names Onshape gives by itself and names of one's own stay as they are",
  (world) =>
    Effect.gen(function* () {
      world.change(
        all(
          suppress("Bore", true),
          suppress("Mixed", true),
          renameFeature("Vgap", "#Clearance"),
          addLast(namedVariable("new-play", "play", "1 mm", "#Play")),
          addLast(feature("new-hole", "hole", "#featureName", [quantity("depth", "2 mm")])),
        ),
      );
      yield* applyAndMerge(world);
      const names = world.onshape.readMain().map(({ name }) => name);
      const kept = ["#featureName", "Boss #depth, #10 and ##2", "##Clearance", "##Play"];
      assert.deepEqual(names.slice(plate.length), [...kept, "#featureName"]);
    }),
  [
    ...plate,
    // Onshape works this name out and keeps it in no parameter.
    feature("Bore", "hole", "#featureName", [quantity("depth", "1 mm")]),
    extrude("Mixed", "Boss #depth, #10 and ##2", "Sketch", "2 mm"),
    namedVariable("Vgap", "gap", "5 mm", TEMPLATE),
  ],
);

scenario("L10 a restored variable is not taken for another new one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(variable("new-rib", "rib", "5 mm")));
    yield* applyAndMerge(world);
    const merged = onshape.readMain();
    onshape.edit(onshape.mainId, "deletes it", (features) => features.slice(0, -1));
    world.sync();
    world.change(addLast(variable("new-gap", "gap", "6 mm")));
    onshape.edit(onshape.mainId, "restores it", () => merged);
    yield* applyAndMerge(world);
    assert.deepEqual(onshape.namesShown().slice(-2), ["#rib = 5 mm", "#gap = 6 mm"]);
  }),
);

scenario("L10 a variable sent without its # and restored is not added a second time", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(namedVariable("new-wall", "wall", "6 mm", "wall")));
    // An older version sent the name as it was.
    onshape.storeAs(TEMPLATE, (usual) => ({ ...usual, name: "wall" }));
    yield* applyAndMerge(world);
    const merged = onshape.readMain();
    onshape.edit(onshape.mainId, "deletes it", (features) => features.slice(0, -1));
    world.sync();
    world.change(addLast(variable("made-anew", "wall", "6 mm")));
    onshape.edit(onshape.mainId, "restores it", () => merged);
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  }),
);

scenario(
  "GO an older version sent a value under the name main has by now",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(setValue("Vgap", "lengthValue", "9 mm"), suppress("Vgap", true)));
      onshape.edit(onshape.mainId, "calls it by its old name", renameFeature("Vgap", "#gap"));
      // The older version left the name alone, and this one would repair it.
      onshape.storeAs(TEMPLATE, (usual) => ({ ...usual, name: "#gap" }));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(onshape.readMain()[0]!.name, "#gap");
    }),
  [namedVariable("Vgap", "gap", "2 mm", TEMPLATE), ...plate],
);

scenario(
  "R1 words that read like another feature's name are still sent as words",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const hole = [quantity("depth", "2 mm")];
      world.change(
        all(
          // "#height" is what the older variable in main is called.
          addLast(extrude("new-boss", "#height", "Sketch", "1 mm")),
          addLast(extrude("new-pad", "#featureName", "Sketch", "1 mm")),
          addLast(feature("new-hole", "hole", "#featureName, deep", hole)),
          addLast(namedVariable("new-faces", "faces", "1 mm", "#faces")),
          (features) =>
            features.map((one) =>
              one.featureId === "new-faces" ? { ...one, featureType: "queryVariable" } : one,
            ),
        ),
      );
      yield* applyAndMerge(world);
      const names = onshape.readMain().map(({ name }) => name);
      assert.deepEqual(names.slice(-4), [
        "##height",
        "##featureName",
        "#featureName, deep",
        "###name",
      ]);
      assert.strictEqual(namesIn(onshape.readMain()).at(-1), "#faces");
    }),
  [...plate, feature("Bore", "hole", "#featureName, deep", [quantity("depth", "1 mm")])],
);

scenario(
  "R1 a name is a copy's only when a feature of that type has it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(
        all(
          renameFeature("Boss", "#depth"),
          addLast(namedVariable("new-wall", "wall", "6 mm", "wall")),
          addLast(extrude("new-copy", "Boss #depth, #10 and ##2", "Sketch", "4 mm")),
          addLast(extrude("new-holes", "Holes for #10", "Sketch", "1 mm")),
        ),
      );
      yield* applyAndMerge(world);
      const shown = onshape.namesShown();
      assert.include(shown, "#depth");
      assert.deepEqual(shown.slice(-3), ["#wall = 6 mm", "Boss 4 mm, ? and #2", "Holes for #10"]);
    }),
  [
    ...plate,
    variable("Vdepth", "depth", "8 mm"),
    extrude("Wall", "wall", "Sketch", "2 mm"),
    extrude("Mixed", "Boss #depth, #10 and ##2", "Sketch", "2 mm"),
    // As an older version sent it.
    extrude("Holes", "Holes for #10", "Sketch", "2 mm"),
  ],
);

scenario("R1 a size alone goes out with the call that has always stored it", (world) =>
  Effect.gen(function* () {
    world.change(all(setValue("Fillet", "radius", "4 mm"), renameFeature("Boss", "Raised")));
    yield* applyAndMerge(world);
    const paths = world.onshape.calls
      .filter(isUpdate)
      .map(({ path }) => path.split("/features/")[1]);
    assert.deepEqual(paths, ["updates", "featureid/Boss"]);
  }),
);

/** A sketch with references by id alone, as Onshape keeps them in constraints. */
const constrained = (ids: ReadonlyArray<string>) =>
  decodeFeature({
    ...feature("Drawn", "newSketch", "On a face", []),
    constraints: ids.map((id, at) => ({
      btType: "BTMSketchConstraint-2",
      entityId: `c${at + 1}`,
      parameters: [
        {
          parameterId: "external",
          queries: [{ nodeId: `N${id}`, queryString: "", deterministicIds: [id] }],
        },
      ],
    })),
  });

for (const isBlamed of [false, true]) {
  scenario(
    `R15 main lost one reference of a sketch, and the draft ${isBlamed ? "points it at something that is gone too" : "only adds another"}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.removeGeometry("JOLD", { inMain: true });
        onshape.removeGeometry("JGONE", { inMain: true });
        world.change((features) =>
          features.map((one) => {
            if (one.featureId !== "Drawn") return one;
            const drawn = constrained(isBlamed ? ["JGONE", "JB"] : ["JOLD", "JB", "JC"]);
            return { ...one, constraints: drawn.constraints ?? [] };
          }),
        );
        yield* world.apply;
        const { state } = yield* world.settled;
        // It may as well have been pointed at something that is gone by now.
        if (!isBlamed) {
          return assert.deepEqual(
            warningsOf(state).map(([, status, reason]) => [status, reason]),
            [["WARNING", mayUndoTheirs]],
          );
        }
        assert.strictEqual(state._tag, "failed", describeState(state));
      }),
    [...plate, constrained(["JOLD", "JB"])],
  );
}

const goneQuery = { queryString: "query=qGone();" };
const bossQuery = { queryString: 'query=qCreatedBy(makeId("Boss"), EntityType.EDGE);' };
for (const [title, picks, isLost] of [
  ["copied into another input that worked", { faces: [goneQuery] }, true],
  ["moved to another input", { entities: [bossQuery], faces: [goneQuery] }, true],
  ["there twice now", { entities: [goneQuery, goneQuery, bossQuery] }, true],
  ["typed again as it was", { entities: [goneQuery, bossQuery] }, false],
] as const) {
  scenario(
    `R15 a pick that main had lost is ${title}`,
    (world) =>
      Effect.gen(function* () {
        world.change((features) =>
          features.map((one) =>
            one.featureId !== "Two"
              ? one
              : Object.entries(picks).reduce(
                  (now, [input, queries]) => withParameter(now, input, { queries }),
                  withParameter(one, "radius", { expression: "2 mm" }),
                ),
          ),
        );
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.strictEqual(state._tag, isLost ? "failed" : "ready-to-merge", describeState(state));
      }),
    [
      ...plate,
      feature("Two", "fillet", "Two lists", [
        { parameterId: "entities", queries: [goneQuery, bossQuery] },
        { parameterId: "faces", queries: [bossQuery] },
        quantity("radius", "1 mm"),
      ]),
    ],
    (onshape) => onshape.removeGeometry("qGone", { inMain: true }),
  );
}

scenario(
  "R15 an edit loses a pick, and neither the synced list nor the branch's has any ids",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(resizeTwo);
      onshape.removeGeometry("qNthElement");
      onshape.answerNextListUnread();
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
      // The next list has them, and shows the loss.
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") {
        return assert.fail(describeState(state));
      }
      assert.include(state.failure.problems[0], { ...lostPick, name: "Two edges" });
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

scenario(
  "R15 an edit loses a pick, and no list has any ids, main's neither",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(resizeTwo);
      onshape.removeGeometry("qNthElement");
      onshape.answerNextListUnread();
      onshape.answerNextListUnread();
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

const projecting = (ids: ReadonlyArray<string>) =>
  feature("Drawn", "newSketch", "On a face", [
    {
      parameterId: "projected",
      queries: ids.map((id) => ({ nodeId: `N${id}`, queryString: "", deterministicIds: [id] })),
    },
  ]);
for (const act of ["adds a pick to", "deletes", "renames"] as const) {
  scenario(
    `L1 L2 a sync without ids did not see that someone pointed a sketch elsewhere, and the draft ${act} it`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.edit(onshape.mainId, "points the sketch elsewhere", (features) =>
          features.map((one) =>
            one.featureId === "Drawn" ? { ...projecting(["JTHEIRS"]), name: one.name } : one,
          ),
        );
        // The sync keeps the ids it knew, and takes main's new version for its own.
        world.syncKeepingIds();
        world.change(
          act === "deletes"
            ? remove("Drawn")
            : (features) =>
                features.map((one) => {
                  if (one.featureId !== "Drawn") return one;
                  if (act === "renames") return { ...one, name: "Mine" };
                  const added = '{"nodeId":"NNEW","queryString":"","deterministicIds":["JNEW"]}';
                  const text = JSON.stringify(one).replace('"queries":[', `"queries":[${added},`);
                  return decodeFeature(JSON.parse(text));
                }),
        );
        if (act === "renames") {
          // That is no conflict, and both changes stay.
          assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
          const merged = JSON.stringify(onshape.main().studio.features);
          assert.include(merged, "JTHEIRS");
          return assert.include(merged, '"Mine"');
        }
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "conflicted");
        assert.include(JSON.stringify(onshape.main().studio.features), "JTHEIRS");
        assert.isFalse(onshape.calls.some((call) => isUpdate(call) || isDeleteFeature(call)));
      }),
    [...plate, projecting(["JLIVE"])],
  );
}

scenario(
  "R15 L7 the synced copy lacks the ids of one feature only, and the draft adds a pick to it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds("Drawn");
      world.change((features) =>
        features.map((one) => {
          if (one.featureId !== "Drawn") return one;
          const added = '{"nodeId":"NNEW","queryString":"","deterministicIds":["JNEW"]}';
          const text = JSON.stringify(one).replace('"queries":[', `"queries":[${added},`);
          return decodeFeature(JSON.parse(text));
        }),
      );
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      const drawn = JSON.stringify(
        onshape.main().studio.features.find(({ featureId }) => featureId === "Drawn"),
      );
      assert.include(drawn, "JNEW");
      assert.include(drawn, "JLIVE", "the pick beside it is gone");
      assert.strictEqual(onshape.calls.filter(isListRead).length, 3, "one more to read the ids");
    }),
  [
    ...plate,
    { ...projecting(["JELSE"]), name: "Else", featureId: OnshapeFeatureId.make("Else") },
    projecting(["JLIVE"]),
  ],
);

for (const isUnread of [false, true]) {
  scenario(
    `R15 the draft removes a dead pick and loses the live one beside it${isUnread ? ", synced without ids" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.removeGeometry("JGONE", { inMain: true });
        if (isUnread) world.forgetIds();
        const live = projecting(["JLIVE"]).parameters;
        world.change((features) =>
          features.map((one) =>
            one.featureId === "Drawn"
              ? {
                  ...one,
                  parameters: isUnread
                    ? JSON.parse(JSON.stringify(live).replace('"JLIVE"', ""))
                    : (live ?? []),
                }
              : one,
          ),
        );
        // Only now, or main's list would show it as lost before.
        onshape.interfere({
          on: isUpdate,
          before: Effect.sync(() => onshape.removeGeometry("JLIVE")),
        });
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.strictEqual(state._tag, "failed", describeState(state));
      }),
    [...plate, projecting(["JLIVE", "JGONE"])],
  );
}

scenario(
  "R15 main gained a reference that is dead already, and the draft renames the sketch",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.removeGeometry("JGONE", { inMain: true });
      onshape.edit(onshape.mainId, "adds a constraint", (features) =>
        features.map((one) =>
          one.featureId === "Drawn"
            ? { ...one, constraints: constrained(["JB", "JGONE"]).constraints ?? [] }
            : one,
        ),
      );
      world.change((features) =>
        features.map((one) => (one.featureId === "Drawn" ? { ...one, name: "Renamed" } : one)),
      );
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
  [...plate, constrained(["JB"])],
);

scenario(
  "R15 every pick there is was lost in main already",
  (world) =>
    Effect.gen(function* () {
      world.change(resizeTwo);
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, READY);
    }),
  [variable("Vheight", "height", "20 mm"), twoPicks("Two", "Two edges")],
  (onshape) => {
    onshape.removeGeometry("queryString", { inMain: true });
    onshape.forceState("Two edges", "OK");
  },
);

scenario(
  "R15 the answer to an edit leaves out ids for no reason",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(resizeTwo);
      onshape.interfere({
        on: isUpdate,
        before: Effect.sync(() => onshape.removeGeometry("qNthElement")),
        after: Effect.sync(() => onshape.restoreGeometry("qNthElement")),
      });
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, READY);
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

scenario(
  "R15 an edited feature lost a pick, and the draft was synced without ids",
  (world) =>
    Effect.gen(function* () {
      world.forgetIds();
      world.change(resizeTwo);
      world.onshape.removeGeometry("qNthElement");
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
      assert.include(state.failure.problems[0], { ...lostPick, name: "Two edges" });
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

for (const comesBack of [true, false]) {
  scenario(
    `R15 an edited feature's edge ${comesBack ? "comes back" : "stays gone"} with a delete`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(all(resizeTwo, remove("Fillet")));
        onshape.removeGeometry("qNthElement");
        onshape.interfere({
          on: isDeleteFeature,
          after: Effect.sync(() => {
            if (comesBack) onshape.restoreGeometry("qNthElement");
          }),
        });
        yield* world.apply;
        const { state } = yield* world.settled;
        if (comesBack) return assert.deepEqual(state, READY);
        if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") {
          return assert.fail(describeState(state));
        }
        assert.include(state.failure.problems[0], { ...lostPick, name: "Two edges" });
      }),
    [...plate, twoPicks("Two", "Two edges")],
  );
}

const pickedById = (id: string) =>
  feature("ById", "fillet", "By id", [
    { parameterId: "entities", queries: [{ deterministicIds: [id] }] },
    quantity("radius", "1 mm"),
  ]);
const repick = (features: ReadonlyArray<OnshapeFeature>) =>
  features.map((one) => (one.featureId === "ById" ? pickedById("JB") : one));

scenario(
  "R1 L5 an edit that only picks another edge by id is sent and reaches main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(repick);
      const { state } = yield* applyAndMerge(world);
      assert.strictEqual(state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isUpdate).length, 1);
      const inMain = onshape.main().studio.features.at(-1);
      assert.include(JSON.stringify(valueOf(inMain, "entities")), "made from JB");
    }),
  [...plate, pickedById("JA")],
);

for (const isFirst of [true, false]) {
  scenario(
    `R1 a pick by id that Onshape accepted but did not store, as the ${isFirst ? "first" : "second"} step`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(
          all(repick, isFirst ? (same) => same : setValue("Vheight", "lengthValue", "9 mm")),
        );
        onshape.interfere({
          on: (call) => isUpdate(call) && JSON.stringify(call).includes("JB"),
          answer: answersUnchanged(world),
        });
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: {
            _tag: "stopped",
            reason: "unexpected-result",
            mismatch: {
              featureId: OnshapeFeatureId.make("ById"),
              name: "By id",
              field: "parameters.entities.queries.0.deterministicIds.0",
              expected: "JB",
              actual: "JA",
            },
          },
        });
      }),
    [...plate, pickedById("JA")],
  );
}

scenario(
  "R9 a pick by id that was cut off is applied again on a new branch",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(repick);
      for (const lose of ["request", "answer"] as const) {
        onshape.interfere({ on: isUpdate, lose });
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      }
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      assert.strictEqual(onshape.calls.filter(isUpdate).length, 3);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.include(JSON.stringify(onshape.main().studio.features.at(-1)), "made from JB");
    }),
  [...plate, pickedById("JA")],
);

scenario(
  "R15 an empty pick that only a list shows is no alarm",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      onshape.interfere({
        on: isUpdate,
        after: Effect.sync(() => onshape.removeGeometry("qNthElement")),
      });
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "ready-to-merge") return assert.fail(describeState(state));
      assert.deepEqual(state.problems, []);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

scenario("R15 a suppressed feature has no lost picks", (world) =>
  Effect.gen(function* () {
    world.change((features) =>
      features.map((one) => (one.featureId === "Fillet" ? { ...one, suppressed: true } : one)),
    );
    world.onshape.interfere({
      on: isUpdate,
      after: Effect.sync(() => world.onshape.removeGeometry("Extrude/1+0")),
    });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, READY);
  }),
);

scenario("R2 a refused reason leaves the verdict standing without it", (world) =>
  Effect.gen(function* () {
    world.change(remove("Sketch"));
    world.onshape.interfere({ on: isAskWhy, fail: new OnshapeBlockedError({ reason: "limited" }) });
    yield* world.apply;
    const { state } = yield* world.settled;
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
    assert.strictEqual(state.failure.problems.length, 3);
    assert.isTrue(state.failure.problems.every(({ reason }) => reason === null));
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
  }),
);

const limited = new OnshapeBlockedError({ reason: "limited", retryAfterSeconds: 3_600 });

scenario("M1 the check is refused, so nothing merges until Apply can run it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isListRead, fail: limited });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepEqual(state, {
      _tag: "failed",
      failure: { _tag: "onshape", error: limited, during: "checking" },
    });
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
    assert.strictEqual(onshape.branches().length, 1);
    const writes = onshape.calls.filter((call) => isAdd(call) || isUpdate(call)).length;
    // Refused again, it still says that only the check is missing.
    onshape.interfere({ on: isListRead, fail: limited });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, state);
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(
      onshape.calls.filter((call) => isAdd(call) || isUpdate(call)).length,
      writes,
      "sent something again",
    );
    assert.strictEqual(onshape.calls.filter(isListRead).length, 3, "two refused, one repeated");
  }),
);

scenario("R5 the read after a merge is refused, and Merge repeats only the read", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isListRead, fail: limited });
    yield* world.merge;
    yield* world.settled;
    // Waits for the refused read, then repeats it.
    assert.strictEqual((yield* world.merge).state._tag, "merged");
    assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
  }),
);

for (const [title, reads, prepare] of [
  ["an unchanged main", 2, () => undefined],
  [
    "a main that moved since the sync",
    3,
    ({ onshape }: World) =>
      onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm")),
  ],
  [
    "one add whose answer was lost",
    2,
    ({ onshape }: World) => onshape.interfere({ on: isAdd, lose: "answer" }),
  ],
] as const) {
  scenario(`reads: Apply and Merge on ${title} read ${reads} feature lists`, (world) =>
    Effect.gen(function* () {
      world.change(addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
      prepare(world);
      yield* world.apply;
      if ((yield* world.settled).state._tag === "interrupted") yield* world.apply;
      yield* world.settled;
      yield* world.merge;
      yield* world.landed;
      yield* world.refreshed;
      assert.strictEqual(world.onshape.calls.filter(isListRead).length, reads);
    }),
  );
}

scenario("reads: discarding a checked batch reads no feature list", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    const reads = world.onshape.calls.filter(isListRead).length;
    yield* world.discard;
    assert.strictEqual(world.onshape.calls.filter(isListRead).length, reads);
  }),
);

const drawnSketch = feature("Drawn", "newSketch", "On a face", [
  { parameterId: "projected", queries: [{ queryString: "", deterministicIds: ["JDC"] }] },
]);

scenario(
  "R15 L1 lists without any ids are no edit, no conflict and no lost pick",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(everyKind, remove("Drawn")));
      onshape.edit(onshape.mainId, "Fillet to 6 mm", setValue("Fillet", "radius", "6 mm"));
      // Every list of this batch: the start, the check, and main after the merge.
      for (let list = 0; list < 3; list += 1) onshape.answerNextListUnread();
      const { state } = yield* applyAndMerge(world);
      assert.strictEqual(state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isListRead).length, 3);
      assert.strictEqual(world.draft().workingFeatures.length, everyKindInMain.length);
    }),
  [...plate, drawnSketch],
);

const drawnWith = (id: string) => (features: ReadonlyArray<OnshapeFeature>) =>
  features.map((one) =>
    one.featureId === "Drawn"
      ? withParameter(one, "projected", {
          queries: [{ nodeId: `N${id}`, queryString: "", deterministicIds: [id] }],
        })
      : one,
  );
const renameDrawn = (features: ReadonlyArray<OnshapeFeature>) =>
  features.map((one) => (one.featureId === "Drawn" ? { ...one, name: "Renamed" } : one));

const radius = setValue("Fillet", "radius", "4 mm");
/** The merge of a new radius and a sketch reference to JB gets lost. */
const loseMergeOfSketch = Effect.fn("loseMergeOfSketch")(function* (
  world: World,
  lose: "request" | "answer",
) {
  world.change(all(radius, drawnWith("JB")));
  yield* world.apply;
  yield* world.settled;
  world.onshape.interfere({ on: isMerge, lose });
  yield* world.merge;
  yield* world.settled;
});
const unclear = { _tag: "interrupted", during: "merging" } as const;

for (const hadItBefore of [false, true]) {
  scenario(
    `L10 R15 a lost merge is not guessed from a list without ids that shows the other edit${hadItBefore ? ", and main once had the reference" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        if (hadItBefore) onshape.edit(onshape.mainId, "picks JB as well", drawnWith("JB"));
        yield* loseMergeOfSketch(world, "request");
        onshape.edit(
          onshape.mainId,
          "makes only the edit of the radius",
          all(radius, drawnWith("JDC")),
        );
        onshape.answerNextListUnread();
        const { state, mayBeInMain } = yield* world.merge;
        assert.deepEqual([state, mayBeInMain], [unclear, true]);
        assert.include(JSON.stringify(world.draft().workingFeatures), "JB");
        assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
        assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
      }),
    [...plate, drawnSketch],
  );
}

scenario(
  "L10 R15 a merge landed, and only the third list of main has the ids to show it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      yield* loseMergeOfSketch(world, "answer");
      const writes = onshape.calls.filter(isUpdate).length;
      for (let look = 0; look < 2; look += 1) {
        onshape.answerNextListUnread();
        assert.deepEqual((yield* world.merge).state, unclear);
      }
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
      assert.strictEqual(onshape.calls.filter(isUpdate).length, writes);
    }),
  [...plate, drawnSketch],
);

/** Its sketch keeps only one of two references, counted from 0. */
const keepReference =
  (kept: number): Change =>
  (features) =>
    features.map((one) => {
      if (one.featureId !== "Drawn") return one;
      const [projected] = one.parameters as ReadonlyArray<{ readonly queries: Array<Schema.Json> }>;
      return withParameter(one, "projected", { queries: [projected!.queries[kept]!] });
    });

/** Each as slow as a save of Weaver's, so that what it does in the background gets done. */
const turnsForWeaver = Effect.fn("turnsForWeaver")(function* ({ file }: World) {
  for (let turn = 0; turn < 20; turn += 1) {
    yield* Effect.promise(() => NodeFS.promises.writeFile(`${file}.turn`, "", { flush: true }));
  }
});

const pairInSketch = feature("Drawn", "newSketch", "On a face", [
  {
    parameterId: "projected",
    queries: ["JA", "JB"].map((id) => ({
      nodeId: `N${id}`,
      queryString: "",
      deterministicIds: [id],
    })),
  },
]);

scenario(
  "L10 R15 a lost merge removes one reference, and someone removes the other one in main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      // Then the draft itself cannot tell the two apart.
      world.forgetIds();
      world.change(all(radius, keepReference(1)));
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(onshape.mainId, "removes the other one", all(radius, keepReference(0)));
      onshape.answerNextListUnread();
      assert.deepEqual((yield* world.merge).state, unclear);
      assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
      assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
    }),
  [...plate, pairInSketch],
);

scenario(
  "L10 R15 the branch was read without ids, and main shows another reference than the draft",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(radius, drawnWith("JB")));
      onshape.edit(onshape.mainId, "picks JB as well", drawnWith("JB"));
      let lists = 0;
      onshape.interfere({
        on: (call) => isListRead(call) && ++lists === 2,
        before: Effect.sync(() => onshape.answerNextListUnread()),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(
        onshape.mainId,
        "makes only the edit of the radius",
        all(radius, drawnWith("JDC")),
      );
      assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
    }),
  [...plate, drawnSketch],
);

scenario(
  "L10 R15 a merge landed for sure, and someone has undone its sketch edit since",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(pocket, drawnWith("JB")));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "answer" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(onshape.mainId, "picks JDC again", drawnWith("JDC"));
      onshape.answerNextListUnread();
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* turnsForWeaver(world);
      assert.notInclude(onshape.events, "Weaver: refreshes the draft from main");
      assert.include(JSON.stringify(world.draft().workingFeatures), "JB");
    }),
  [...plate, drawnSketch],
);

scenario(
  "L10 R15 main had made one edit already, and the branch and the draft came without ids",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(all(radius, keepReference(1)));
      onshape.edit(onshape.mainId, "removes the first one as well", keepReference(1));
      let lists = 0;
      onshape.interfere({
        on: (call) => isListRead(call) && ++lists === 2,
        before: Effect.sync(() => onshape.answerNextListUnread()),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.interfere({ on: isMerge, lose: "answer" });
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
  [...plate, pairInSketch],
);

scenario(
  "L10 R15 a new sketch landed for sure, and someone has changed its reference since",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const sketch = (...ids: ReadonlyArray<string>) =>
        decodeFeature({ ...constrained(ids), featureId: "new-sketch", name: "New sketch" });
      world.change(addLast(sketch("JA", "JB")));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "answer" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(onshape.mainId, "picks JC instead of JB", (features) =>
        features.map((one) =>
          one.name === "New sketch"
            ? decodeFeature(JSON.parse(JSON.stringify(one).replaceAll("JB", "JC")))
            : one,
        ),
      );
      onshape.answerNextListUnread();
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* turnsForWeaver(world);
      assert.notInclude(onshape.events, "Weaver: refreshes the draft from main");
    }),
);

scenario("L7 a new sketch has a reference without the field for its ids", (world) =>
  Effect.gen(function* () {
    const blank = JSON.stringify(constrained(["JA", "JB"])).replace(
      ',"deterministicIds":["JB"]',
      "",
    );
    world.change(addLast(decodeFeature({ ...JSON.parse(blank), featureId: "new-sketch" })));
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "pick-missing" },
    });
  }),
);

const boss = 'query=qCreatedBy(makeId("Boss"), EntityType.EDGE);';
const nth = "query=qNthElement(qEverything(EntityType.EDGE), 7);";
for (const [title, queries, isHonest] of [
  ["chose a pick that finds nothing", ["query=qNothing();"], false],
  ["copied a pick that found nothing before", [nth, nth], false],
  ["only swapped two picks that found nothing before", [nth, boss], true],
] as const) {
  scenario(
    `R15 no list of this batch has ids, and the draft ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.forgetIds();
        world.change(
          all(radius, (features) =>
            features.map((one) =>
              one.featureId === "Two"
                ? withParameter(one, "entities", {
                    queries: queries.map((queryString) => ({ queryString })),
                  })
                : one,
            ),
          ),
        );
        for (const gone of ["qNothing", "qCreatedBy", "qNthElement"])
          onshape.removeGeometry(gone, { inMain: true });
        onshape.answerNextListUnread();
        onshape.answerNextListUnread();
        yield* world.apply;
        const { state } = yield* world.settled;
        if (isHonest) return assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
        assert.deepEqual(state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "picks-unreadable" },
        });
      }),
    [...plate, twoPicks("Two", "Two edges")],
  );
}

/** Edits the working file as text, below what Weaver knows about picks. */
const editText =
  (from: RegExp, to: string): Change =>
  (features) => {
    const text = JSON.stringify(features);
    assert.match(text, from);
    return JSON.parse(text.replace(from, to)).map((one: unknown) => decodeFeature(one));
  };
for (const [title, change, isKept] of [
  ["one that main has", editText(/,"deterministicIds":\["JA"\]/, ""), true],
  [
    "one that main has, without its empty query",
    editText(/"queryString":"","deterministicIds":\["JA"\]/, '"btType":"BTMIndividualQuery-138"'),
    true,
  ],
  [
    "a new one",
    editText(
      /\{"nodeId":"[^"]*","queryString":"","deterministicIds":\["JA"\]\}/,
      '{"queryString":""}',
    ),
    false,
  ],
] as const) {
  scenario(
    `L7 the file has a sketch reference without the field for its ids: ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(all(editText(/"JB"/, '"JC"'), change));
        yield* world.apply;
        const { state } = yield* world.settled;
        if (!isKept) {
          return assert.deepEqual(state, {
            _tag: "failed",
            failure: { _tag: "stopped", reason: "pick-missing" },
          });
        }
        assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
        yield* world.merge;
        yield* world.landed;
        const main = JSON.stringify(onshape.readMain());
        for (const id of ["JA", "JC"]) assert.include(main, `"${id}"`);
      }),
    [...plate, constrained(["JA", "JB"])],
  );
}

scenario(
  "L7 a sketch keeps its references when main's list came back without ids, on the second try",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(renameDrawn);
      onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm"));
      onshape.answerNextListUnread();
      // Someone may have pointed the reference elsewhere, and this list cannot tell.
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
      assert.isFalse(onshape.calls.some(isUpdate));
      const { state } = yield* applyAndMerge(world);
      assert.strictEqual(state._tag, "merged");
      const inMain = onshape.main().studio.features.at(-1)!;
      assert.strictEqual(inMain.name, "Renamed");
      assert.include(JSON.stringify(valueOf(inMain, "projected")), "JDC");
    }),
  [...plate, drawnSketch],
);

scenario(
  "L7 U1 a sketch synced without ids is applied after one extra read",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(renameDrawn);
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.include(JSON.stringify(onshape.main().studio.features.at(-1)), "JDC");
      assert.strictEqual(onshape.calls.filter(isListRead).length, 3);
    }),
  [...plate, drawnSketch],
);

scenario(
  "L7 U1 a sketch whose references nobody knows is not sent, until a list shows them",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(renameDrawn);
      onshape.answerNextListUnread();
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
      assert.isFalse(onshape.calls.some(isUpdate));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.include(JSON.stringify(onshape.main().studio.features.at(-1)), "JDC");
    }),
  [...plate, drawnSketch],
);

scenario(
  "U1 a sketch reference that is really empty does not block editing its sketch",
  (world) =>
    Effect.gen(function* () {
      world.change(renameDrawn);
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(world.onshape.main().studio.features.at(-1)!.name, "Renamed");
    }),
  [...plate, drawnSketch],
  (onshape) => onshape.removeGeometry("JDC", { inMain: true }),
);

const copyReference = (features: ReadonlyArray<OnshapeFeature>) =>
  features.map((one) =>
    one.featureId === "Drawn"
      ? decodeFeature({
          ...one,
          parameters: [
            ...(one.parameters as ReadonlyArray<object>),
            {
              parameterId: "copied",
              queries: [{ nodeId: "new", queryString: "", deterministicIds: [] }],
            },
          ],
        })
      : one,
  );

scenario(
  "L7 a copied reference is refused when the sync had ids",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(copyReference);
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "pick-missing" },
      });
      assert.isFalse(onshape.calls.some(isUpdate));
    }),
  [...plate, drawnSketch],
);

scenario(
  "L7 R15 a copied reference that names nothing is refused, not sent",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(copyReference);
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "pick-missing" },
      });
      assert.isFalse(onshape.calls.some(isUpdate));
    }),
  [...plate, drawnSketch],
);

const twoReferences = feature("Drawn", "newSketch", "On a face", [
  {
    parameterId: "projected",
    queries: [
      { queryString: "", deterministicIds: ["JDC"] },
      { queryString: "", deterministicIds: ["JFF"] },
    ],
  },
]);

for (const [title, someoneElse] of [
  ["nobody touched", (features) => features],
  [
    "someone else renamed",
    (features) =>
      features.map((one) => (one.featureId === "Drawn" ? { ...one, name: "Theirs" } : one)),
  ],
] satisfies ReadonlyArray<readonly [string, Change]>) {
  scenario(
    `L7 removing one of two references of a sketch ${title} keeps the other one's id`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.forgetIds();
        world.change((features) =>
          features.map((one) =>
            one.featureId === "Drawn"
              ? withParameter(one, "projected", {
                  queries: (valueOf(one, "projected") as ReadonlyArray<Schema.Json>).slice(1),
                })
              : one,
          ),
        );
        onshape.edit(onshape.mainId, title, someoneElse);
        onshape.rewriteReferences("Drawn");
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        const inMain = JSON.stringify(onshape.main().studio.features.at(-1));
        assert.include(inMain, "JFF");
        assert.notInclude(inMain, "JDC");
      }),
    [...plate, twoReferences],
  );
}

scenario(
  "L3 an old reference is not put back over the one someone else picked",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(renameDrawn);
      onshape.edit(onshape.mainId, "picks JC for the sketch", drawnWith("JC"));
      onshape.answerNextListUnread();
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.include(JSON.stringify(onshape.main().studio.features.at(-1)), "JC");
    }),
  [...plate, drawnSketch],
);

scenario(
  "R1 L5 a sketch reference picked anew by id is sent and reaches main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(drawnWith("JB"));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isUpdate).length, 1);
      const inMain = onshape.main().studio.features.at(-1);
      assert.include(JSON.stringify(valueOf(inMain, "projected")), "JB");
    }),
  [...plate, drawnSketch],
);

scenario(
  "L5 a click on a reference that was synced without ids is sent and reaches main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(drawnWith("JB"));
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      const inMain = onshape.main().studio.features.at(-1);
      assert.include(JSON.stringify(valueOf(inMain, "projected")), "JB");
    }),
  [...plate, drawnSketch],
);

scenario(
  "L1 main and the draft picked different edges for the same reference",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(drawnWith("JB"));
      onshape.edit(onshape.mainId, "picks JC for the sketch", drawnWith("JC"));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "conflicted");
      if (state._tag !== "conflicted") return;
      assert.include(state.conflicts[0], { _tag: "same-field", field: "projected" });
    }),
  [...plate, drawnSketch],
);

scenario(
  "R4 L5 a lost merge that only changed ids is not taken as landed",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(drawnWith("JB"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm"));
      assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
      assert.include(JSON.stringify(world.draft().workingFeatures), "JB");
    }),
  [...plate, drawnSketch],
);

scenario(
  "R15 U1 a check that needs ids and gets none can be repeated",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(drawnWith("JB"));
      const unread = Effect.sync(() => onshape.answerNextListUnread());
      // Twice, because the second read goes through recovery.
      for (let read = 0; read < 2; read += 1) {
        // The first list of all is main's, before anything is sent.
        if (read === 0) onshape.interfere({ on: isUpdate, after: unread });
        else yield* unread;
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "picks-unreadable" },
        });
      }
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      assert.strictEqual(onshape.calls.filter(isUpdate).length, 1);
    }),
  [...plate, drawnSketch],
);

for (const [title, interference] of [
  ["refused", { fail: limited }],
  ["lost", { lose: "answer" }],
] as const) {
  scenario(`L10 R6 merged by hand, and the read that would show it is ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      yield* world.apply;
      yield* world.settled;
      const branch = onshape.workspace((yield* world.read)!.branchWorkspaceId!)!;
      onshape.edit(onshape.mainId, "merges the branch by hand", () => branch.studio.features);
      onshape.interfere({ on: isListRead, ...interference });
      yield* world.merge;
      yield* world.settled;
      assert.strictEqual((yield* world.discard).state._tag, "merged");
      assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
    }),
  );
}

scenario("R15 R9 an add that lost a pick is cut off, and the list shows it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(twoPicks("new-two", "Two edges")));
    onshape.removeGeometry("qNthElement");
    onshape.interfere({ on: isAdd, lose: "answer" });
    yield* world.apply;
    yield* world.settled;
    yield* world.apply;
    const { state } = yield* world.settled;
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
    assert.include(state.failure.problems[0], { ...lostPick, name: "Two edges" });
  }),
);

scenario("R2 a feature without a state blocks the merge", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({
      on: isUpdate,
      after: Effect.sync(() => world.onshape.hideState("Boss")),
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
    assert.include(state.failure.problems[0], { name: "Boss", status: "UNKNOWN" });
  }),
);

scenario(
  "R3 an old failure and a new warning do not block, and each is labelled",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "77 mm"));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "ready-to-merge");
      if (state._tag !== "ready-to-merge") return;
      assert.deepEqual(
        state.problems.map(({ name, status, brokenBefore }) => [name, status, brokenBefore]),
        [
          ["Fillet 1", "WARNING", false],
          ["Old break", "ERROR", true],
        ],
      );
      assert.isFalse(world.onshape.calls.some(isAskWhy), "nothing new failed, so nothing to ask");
    }),
  [...plate, fillet("Broken", "Old break", "Gone", "1 mm")],
);

const row = (count: number, name: string) =>
  Array.from({ length: count }, (_, at) =>
    extrude(`${name}${at}`, `${name} ${at}`, "Sketch", "1 mm"),
  );
/** A new feature right after each of the first `count` old ones. */
const addBetween =
  (count: number): Change =>
  (features) =>
    features.flatMap((one) => {
      const at = one.featureId.startsWith("Old") ? Number(one.featureId.slice(3)) : count;
      return at < count ? [one, extrude(`new${at}`, `New ${at}`, one.featureId, "2 mm")] : [one];
    });
const longPart = [...plate, ...row(80, "Old")];
const problemsOf = (state: CadBatchState) => {
  if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") {
    return assert.fail(describeState(state));
  }
  return state.failure.problems;
};
/** Each problem by name, with the first cause it is put down to. */
const causesOf = (state: CadBatchState) => {
  const problems = problemsOf(state);
  const names = new Map(problems.map(({ featureId, name }) => [featureId, name]));
  return problems.map(({ name, causedBy }) => [
    name,
    causedBy === null || causedBy === undefined ? null : (names.get(causedBy) ?? causedBy),
  ]);
};
/** Neither now, nor after a restart, nor by trying again on the same branch. */
const neverMerges = Effect.fn("neverMerges")(function* (world: World) {
  const { state } = (yield* world.read)!;
  assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  yield* world.restart;
  assert.deepEqual((yield* world.read)!.state, state);
  assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
  assert.isFalse(world.onshape.calls.some(isMerge));
});

scenario("AP every refused change is named after one send", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        setValue("Vheight", "lengthValue", "35 mm"),
        setValue("Fillet", "radius", "#missing"),
        addLast(extrude("good", "Good", "Sketch", "2 mm")),
        setValue("Boss", "depth", "#gone"),
      ),
    );
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepEqual(causesOf(state), [
      ["Fillet 1", null],
      ["Boss", null],
    ]);
    assert.include(problemsOf(state)[0], {
      status: "ERROR",
      reason: "A parameter does not match its feature spec",
      operationIndex: 1,
      brokenBefore: false,
    });
    assert.strictEqual(onshape.calls.filter(isAdd).length, 1, "the good one was sent as well");
    yield* neverMerges(world);
  }),
);

/** The name a new feature is sent with, as people read it. */
const decodeAdd = Schema.decodeUnknownSync(
  Schema.Struct({ body: Schema.Struct({ feature: Schema.Record(Schema.String, Schema.Json) }) }),
);
const addedName = (call: object) => {
  const { feature } = decodeAdd(call).body;
  return shownName({ ...feature, name: String(feature.name) });
};
const refuseAdd = ({ onshape }: World, name: string, status = 400) =>
  onshape.interfere({
    on: (call) => isAdd(call) && addedName(call) === name,
    answer: { status, body: { message: "No such option" } },
  });

for (const count of [2, 30]) {
  scenario(
    `AP a new feature is refused, what needs it is left out, and the rest lands in place (${count} places)`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(
          all(
            addBetween(count),
            addAfter("new1", extrude("needs", "Needs it", "new1", "1 mm")),
            addLast(extrude("far", "Needs that", "needs", "1 mm")),
            remove("Old70"),
          ),
        );
        refuseAdd(world, "New 1");
        yield* world.apply;
        const settled = yield* world.settled;
        assert.deepEqual(causesOf(settled.state), [
          ["New 1", null],
          ["Needs it", "New 1"],
          ["Needs that", "New 1"],
        ]);
        const [refused, left] = problemsOf(settled.state);
        assert.strictEqual(refused?.reason, "No such option");
        assert.strictEqual(left?.reason, 'Not sent, because it needs "New 1".');
        const missing = new Set(["New 1", "Needs it", "Needs that"]);
        assert.deepEqual(
          onshape.workspace(settled.branchWorkspaceId!)!.studio.features.map(({ name }) => name),
          world
            .draft()
            .workingFeatures.map(({ name }) => name)
            .filter((name) => !missing.has(name)),
        );
        yield* neverMerges(world);
      }),
    longPart,
  );
}

scenario("AP a refused variable takes along what uses it", (world) =>
  Effect.gen(function* () {
    world.change(
      all(
        addAfter("Vheight", variable("new-gap", "gap", "4 mm")),
        addLast(extrude("uses", "Uses it", "Sketch", "#gap")),
        addLast(extrude("other", "Other", "Sketch", "#gapless")),
      ),
    );
    refuseAdd(world, "#gap");
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["#gap", null],
      ["Other", null],
      ["Uses it", "#gap"],
    ]);
    yield* neverMerges(world);
  }),
);

scenario("AP a pattern names the refused feature only by its id", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const pattern = feature("pattern", "linearPattern", "Pattern", [
      { parameterId: "note", namespace: "", value: 'a 5" plate' },
      { parameterId: "instanceFunction", featureIds: ["depth"] },
    ]);
    world.change(
      all(
        addLast(extrude("depth", "Refused", "Sketch", "1 mm")),
        addLast(pattern),
        // Has an input called like the refused feature's id, and does not need it.
        addLast(extrude("other", "Other", "Sketch", "1 mm")),
      ),
    );
    refuseAdd(world, "Refused");
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["Refused", null],
      ["Pattern", "Refused"],
    ]);
    assert.strictEqual(onshape.calls.filter(isAdd).length, 2, "Refused and Other");
  }),
);

const madeInOnshape = "Fabcdefghijklmn_0";
for (const [title, padding, cause] of [
  ["a pick made in Onshape names its cause", 10, "Named"],
  ["a tiny pick that unpacks to a gigantic one is not unpacked", 2_000_000, null],
] as const) {
  scenario(
    `AP ${title}`,
    (world) =>
      Effect.gen(function* () {
        const text = Buffer.concat([Buffer.alloc(padding), Buffer.from(madeInOnshape)]);
        const packed = NodeZlib.deflateSync(text).toString("base64");
        const queryString = `query=qCompressed(1.0,"&1$${packed}",id);`;
        world.change(
          all(
            setValue(madeInOnshape, "depth", "999 mm"),
            addLast(
              feature("huge", "fillet", "Huge", [
                { parameterId: "entities", queries: [{ queryString }] },
                quantity("radius", "999 mm"),
              ]),
            ),
          ),
        );
        yield* world.apply;
        assert.deepEqual(causesOf((yield* world.settled).state), [
          ["Named", null],
          ["Huge", cause],
        ]);
      }),
    [...plate, extrude(madeInOnshape, "Named", "Sketch", "2 mm")],
  );
}

scenario(
  "AP an edit that needs a refused feature is left out, and is not a cause itself",
  (world) =>
    Effect.gen(function* () {
      world.change(
        all(
          addAfter("Sketch", variable("new-gap", "gap", "4 mm")),
          setValue("Boss", "depth", "#gap"),
          addLast(extrude("on-boss", "On the boss", "Boss", "999 mm")),
        ),
      );
      refuseAdd(world, "#gap");
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(causesOf(state), [
        ["#gap", null],
        ["Boss", "#gap"],
        ["On the boss", "#gap"],
      ]);
      yield* neverMerges(world);
    }),
);

scenario("AP main got a variable of the same name at the same place as the refused one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        addAfter("Sketch", variable("new-gap", "gap", "4 mm")),
        setValue("Boss", "depth", "#gap"),
      ),
    );
    const theirs = addAfter("Sketch", variable("their-gap", "gap", "6 mm"));
    onshape.edit(onshape.mainId, "Another gap", theirs);
    refuseAdd(world, "#gap");
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["#gap", null],
      ["Boss", "#gap"],
    ]);
  }),
);

scenario("AP a refused variable is set again by a good one", (world) =>
  Effect.gen(function* () {
    world.change(
      all(
        addLast(variable("w1", "w", "1 mm")),
        addLast(extrude("early", "Early", "Sketch", "#w")),
        addLast(variable("w2", "w", "2 mm")),
        addLast(extrude("late", "Late", "Sketch", "#w")),
      ),
    );
    world.onshape.interfere({
      on: (call) => isAdd(call) && JSON.stringify(call).includes("1 mm"),
      answer: { status: 400, body: { message: "No such option" } },
    });
    yield* world.apply;
    const { state, branchWorkspaceId } = yield* world.settled;
    assert.deepEqual(causesOf(state), [
      ["#w", null],
      ["Early", "#w"],
    ]);
    const { features } = world.onshape.workspace(branchWorkspaceId!)!.studio;
    assert.include(summary(features), "Late #w");
  }),
);

for (const [title, before] of [
  ["an empty text", '""'],
  ["a text with a quote in it", String.raw`"a\"b"`],
] as const) {
  scenario(`AP a query names the refused feature after ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const queryString = `query=foo(${before}, makeId("depth"));`;
      world.change(
        all(
          addLast(extrude("depth", "Refused", "Sketch", "1 mm")),
          addLast(
            feature("on-it", "fillet", "On it", [
              { parameterId: "entities", queries: [{ queryString }] },
              quantity("radius", "1 mm"),
            ]),
          ),
        ),
      );
      refuseAdd(world, "Refused");
      yield* world.apply;
      assert.deepEqual(causesOf((yield* world.settled).state), [
        ["Refused", null],
        ["On it", "Refused"],
      ]);
      assert.strictEqual(
        onshape.calls.filter(isAdd).length,
        1,
        "sent with an id Onshape never saw",
      );
    }),
  );
}

scenario("AP main got a feature since the sync, and something else there uses it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Extrude/1+0", "depth", "999 mm"));
    onshape.edit(onshape.mainId, "Theirs on the extrude, and the boss on it", (features) =>
      addAfter(
        "Extrude/1+0",
        extrude("theirs", "Theirs", "Extrude/1+0", "1 mm"),
      )(features).map((one) =>
        one.featureId === "Boss" ? extrude("Boss", "Boss", "theirs", "5 mm") : one,
      ),
    );
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["Extrude 1", null],
      ["Theirs", "Extrude 1"],
      ["Fillet 1", "Extrude 1"],
      ["Boss", "Extrude 1"],
    ]);
  }),
);

scenario(
  "AP a feature that was broken in main gets a bad repair",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(
        all(setValue("Broken", "radius", "#missing"), setValue("Boss", "depth", "999 mm")),
      );
      yield* world.apply;
      const problems = problemsOf((yield* world.settled).state);
      assert.deepEqual(
        problems.map(({ name, reason }) => [name, reason]),
        [
          ["Boss", "Extrude no selected region"],
          ["Old break", "A parameter does not match its feature spec"],
        ],
      );
      assert.notInclude(JSON.stringify(onshape.calls.filter(isAskWhy)), "Broken");
    }),
  [...plate, fillet("Broken", "Old break", "Gone", "1 mm")],
);

scenario("AP Onshape refuses a new feature without saying why", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(addLast(extrude("mute", "Mute", "Sketch", "1 mm")), setValue("Boss", "depth", "999 mm")),
    );
    onshape.interfere({ on: isAdd, answer: { status: 400, body: {} } });
    yield* world.apply;
    const problems = problemsOf((yield* world.settled).state);
    assert.deepEqual(
      problems.map(({ name, reason }) => [name, reason]),
      [
        ["Boss", "Extrude no selected region"],
        ["Mute", null],
      ],
    );
    assert.notInclude(JSON.stringify(onshape.calls.filter(isAskWhy)), "mute");
  }),
);

scenario("AP a variable that failed is set again by a good one", (world) =>
  Effect.gen(function* () {
    world.change(
      all(
        addLast(variable("w1", "w", "999 mm")),
        addLast(variable("w2", "w", "2 mm")),
        addLast(extrude("uses", "Uses it", "Gone", "#w")),
      ),
    );
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["#w", null],
      ["Uses it", null],
    ]);
  }),
);

scenario("AP the first feature of a chain fails, and 40 others with it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const chain = Array.from({ length: 41 }, (_, at) =>
      extrude(
        `c${at}`,
        `Chain ${at}`,
        at === 0 ? "Sketch" : `c${at - 1}`,
        at === 0 ? "999 mm" : "1 mm",
      ),
    );
    world.change(
      all(
        (features) => [...features, ...chain],
        addLast(extrude("alone", "Alone", "Gone", "1 mm")),
      ),
    );
    yield* world.apply;
    const { state } = yield* world.settled;
    const problems = problemsOf(state);
    assert.strictEqual(problems.length, 42);
    assert.deepEqual(causesOf(state).slice(0, 3), [
      ["Chain 0", null],
      ["Alone", null],
      ["Chain 1", "Chain 0"],
    ]);
    assert.isTrue(
      causesOf(state)
        .slice(2)
        .every(([, cause]) => cause === "Chain 0"),
    );
    const asked = onshape.calls.filter(isAskWhy);
    assert.strictEqual(asked.length, 1);
    assert.include(JSON.stringify(asked[0]), problems[0]!.featureId);
    assert.notInclude(JSON.stringify(asked[0]), problems[2]!.featureId);
  }),
);

scenario(
  "AP what was broken in main is not the cause of something new",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(setValue("Boss", "depth", "999 mm"), setValue("Uses", "depth", "2 mm")));
      onshape.forceState("Uses", "ERROR");
      yield* world.apply;
      const { state } = yield* world.settled;
      const [first] = problemsOf(state).filter(({ brokenBefore }) => !brokenBefore);
      assert.strictEqual(first?.name, "Boss");
      assert.isNull(first?.causedBy);
      assert.deepEqual(
        causesOf(state).filter(([name]) => name === "Uses"),
        [["Uses", null]],
      );
    }),
  [
    ...plate,
    fillet("Broken", "Old break", "Gone", "1 mm"),
    extrude("Uses", "Uses", "Broken", "1 mm"),
  ],
);

for (const status of [401, 403, 409]) {
  scenario(`AP a ${status} is about more than one change, so the send stops`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      onshape.interfere({ on: isUpdate, answer: { status, body: { message: "No" } } });
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "rejected", step: "operation", operationIndex: 0, status, message: "No" },
      });
      assert.isFalse(onshape.calls.some(isAdd));
    }),
  );
}

scenario(
  "AP a reference looks lost, main has lost it too, and Onshape did not store what was sent",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(resizeTwo);
      onshape.interfere({
        on: isUpdate,
        before: Effect.sync(() => onshape.removeGeometry("qNthElement", { inMain: true })),
        answer: {
          status: 200,
          get body() {
            return { features: onshape.readMain() };
          },
        },
      });
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "stopped") {
        return assert.fail(describeState(state));
      }
      assert.strictEqual(state.failure.reason, "unexpected-result");
    }),
  [...plate, twoPicks("Two", "Two edges")],
);

// An answer is lost in the middle of a long send.

const longSend: Change = (features) => [...features, ...row(30, "Late")];
const lateNames = Array.from({ length: 30 }, (_, at) => `Late ${at}`);
const isLate = (at: number) => (call: OnshapeCall) =>
  isAdd(call) && JSON.stringify(call).includes(`"name":"Late ${at}"`);
/** The send is cut off at its 20th feature. Returns the branch and the request. */
const cutOffAt20 = Effect.fn("cutOffAt20")(function* (world: World, lose: "request" | "answer") {
  const { onshape } = world;
  world.change(longSend);
  onshape.interfere({ on: isLate(19), lose });
  yield* world.apply;
  const { state, branchWorkspaceId } = yield* world.settled;
  assert.deepEqual(state, { _tag: "interrupted", during: "applying" });
  return { branch: branchWorkspaceId!, request: onshape.calls.findLast(isLate(19))! };
});
const lateOnesIn = ({ onshape }: World) =>
  onshape
    .main()
    .studio.features.map(({ name }) => name)
    .filter((name) => name.startsWith("Late"));

for (const lose of ["request", "answer"] as const) {
  const goesOn = lose === "request";
  scenario(
    `GO the 20th of 30 ${lose}s is lost, and the send ${goesOn ? "goes on from there" : "starts over"}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const { branch } = yield* cutOffAt20(world, lose);
        const lists = onshape.calls.filter(isListRead).length;
        const merged = yield* applyAndMerge(world);
        assert.strictEqual(merged.state._tag, "merged");
        assert.deepEqual(lateOnesIn(world), lateNames);
        assert.strictEqual(onshape.calls.filter(isAdd).length, goesOn ? 31 : 50);
        assert.strictEqual(onshape.calls.filter(isCreateBranch).length, goesOn ? 1 : 2);
        assert.strictEqual(onshape.calls.filter(isListRead).length - lists, 2);
        assert.strictEqual(onshape.workspace(branch) === undefined, goesOn);
      }),
  );
}

scenario("GO the lost request arrives after the version was read", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const { request } = yield* cutOffAt20(world, "request");
    onshape.interfere({
      on: isLate(25),
      before: Effect.sync(() => onshape.arriveLate(request)),
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    if (state._tag !== "failed" || state.failure._tag !== "stopped") {
      return assert.fail(describeState(state));
    }
    assert.strictEqual(state.failure.reason, "branch-changed");
    assert.strictEqual(state.failure.mismatch?.name, "Late 19");
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  }),
);

scenario("GO someone edited the branch while contact was lost", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const { branch } = yield* cutOffAt20(world, "request");
    onshape.edit(branch, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
    const theirs = onshape.workspace(branch)!.microversion;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(lateOnesIn(world), lateNames);
    assert.strictEqual(onshape.workspace(branch)?.microversion, theirs, "it was written to");
  }),
);

scenario("GO Onshape does not say which version its writes made", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.keepVersionsQuiet();
    yield* cutOffAt20(world, "request");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(lateOnesIn(world), lateNames);
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 2);
  }),
);

for (const count of [10, 40]) {
  scenario(
    `GO features go between others, ${count} places, and one request in the middle is lost`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        // Two neighbors, so that the bar does not move right before the second.
        world.change(
          all(addBetween(count), addAfter("new5", extrude("n5", "Next 5", "new5", "1 mm"))),
        );
        const wanted = summary(world.draft().workingFeatures);
        onshape.interfere({
          on: (call) => isAdd(call) && JSON.stringify(call).includes('"name":"Next 5"'),
          lose: "request",
        });
        yield* world.apply;
        yield* world.settled;
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        assert.deepEqual(summary(onshape.main().studio.features), wanted);
        assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
      }),
    longPart,
  );
}

scenario("GO a change was refused before contact was lost", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    refuseAdd(world, "Late 3");
    world.change(addLast(extrude("on3", "On late 3", "Late3", "1 mm")));
    world.change((features) => [
      ...features.slice(0, -1),
      ...row(30, "Late"),
      ...features.slice(-1),
    ]);
    onshape.interfere({ on: isLate(19), lose: "request" });
    yield* world.apply;
    yield* world.settled;
    yield* world.restart;
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [
      ["Late 3", null],
      ["On late 3", "Late 3"],
    ]);
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
    const isDependent = (call: OnshapeCall) => JSON.stringify(call).includes('"On late 3"');
    assert.isFalse(onshape.calls.some(isDependent), "sent although it needs the refused one");
    yield* neverMerges(world);
  }),
);

scenario("GO a limit in the middle needs no wait and no new branch", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(longSend);
    onshape.interfere({ on: isLate(19), fail: new OnshapeBlockedError({ reason: "limited" }) });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    yield* world.applyAtOnce;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(onshape.calls.filter(isAdd).length, 31);
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
  }),
);

scenario(
  "GO a limit stops the bar in the middle, and the next feature belongs at the end",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(addBetween(40), addLast(extrude("last", "Last", "Sketch", "1 mm"))));
      const wanted = summary(world.draft().workingFeatures);
      // The 41st move would take the bar from the last place to the end.
      let moves = 0;
      onshape.interfere({
        on: (call) => isBarMove(call) && ++moves === 41,
        fail: new OnshapeBlockedError({ reason: "limited" }),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(summary(onshape.main().studio.features), wanted);
      assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
    }),
  longPart,
);

for (const [count, nth, moves] of [
  [10, 9, 13],
  [40, 31, 43],
] as const) {
  scenario(
    `GO a limit on the ${nth}th of ${count} features in many places, right after the bar has moved`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(addBetween(count));
        const wanted = summary(world.draft().workingFeatures);
        let adds = 0;
        onshape.interfere({
          on: (call) => isAdd(call) && ++adds === nth,
          fail: new OnshapeBlockedError({ reason: "limited" }),
        });
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "failed");
        yield* world.restart;
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        assert.deepEqual(summary(onshape.main().studio.features), wanted);
        assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
        assert.strictEqual(onshape.calls.filter(isAdd).length, count + 1);
        assert.strictEqual(barMoves(world), moves);
      }),
    longPart,
  );
}

scenario(
  "GO the user tries again before Onshape allows enough moves of the bar",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addBetween(40));
      let moves = 0;
      onshape.interfere({
        on: (call) => isBarMove(call) && ++moves === 30,
        fail: new OnshapeBlockedError({ reason: "limited" }),
      });
      yield* world.apply;
      yield* world.settled;
      onshape.allowBarMoves(5);
      yield* world.apply;
      assert.include(describeState((yield* world.settled).state), "too-few-bar-moves");
      onshape.allowBarMoves(90);
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
      assert.strictEqual(onshape.calls.filter(isAdd).length, 40);
    }),
  longPart,
);

for (const [title, isClockBack, seconds] of [
  ["the clock was set back an hour", true, 30],
  ["the first look at the branch got no answer", false, 0],
] as const) {
  scenario(`GO ${title}, and the wait is no longer than it has to be`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* Effect.gen(function* () {
        yield* cutOffAt20(world, "request");
        if (isClockBack) {
          yield* TestClock.adjust("-1 hour");
        } else {
          yield* TestClock.adjust("31 seconds");
          onshape.interfere({
            on: (call) => call.path.endsWith("/currentmicroversion"),
            fail: new OnshapeUnavailableError({ maybeSent: true }),
          });
          yield* world.applyAtOnce;
          yield* TestClock.adjust("0 seconds");
          assert.strictEqual((yield* world.settled).state._tag, "interrupted");
        }
        yield* world.applyAtOnce;
        yield* TestClock.adjust(`${seconds} seconds`);
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      }).pipe(Effect.provide(TestClock.layer()));
      assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
    }),
  );
}

scenario("GO a batch from before Weaver kept versions starts over", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* cutOffAt20(world, "request");
    const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
    delete saved.versionAfter;
    NodeFS.writeFileSync(world.file, JSON.stringify(saved));
    yield* world.restart;
    yield* world.read;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(lateOnesIn(world), lateNames);
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 2);
  }),
);

scenario("GO trying again at once waits until a lost request can no longer arrive", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const { request } = yield* Effect.gen(function* () {
      const cut = yield* cutOffAt20(world, "request");
      const looks = () =>
        onshape.calls.filter((call) => call.path.endsWith("/currentmicroversion")).length;
      const before = looks();
      yield* world.applyAtOnce;
      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(looks(), before, "looked too early");
      onshape.arriveLate(cut.request);
      yield* TestClock.adjust("1 second");
      return cut;
    }).pipe(Effect.provide(TestClock.layer()));
    assert.isDefined(request);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 2);
  }),
);

scenario("AP a change is refused, and the check runs into a limit", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(setValue("Boss", "depth", "#gone"), setValue("Vheight", "lengthValue", "35 mm")),
    );
    const error = new OnshapeBlockedError({ reason: "limited" });
    onshape.interfere({ on: isListRead, fail: error });
    yield* world.apply;
    // While checking would mean that every change is on the branch.
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "onshape", error, during: "applying" },
    });
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [["Boss", null]]);
  }),
);

scenario("AP a change is refused, and the check is cut off", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(setValue("Boss", "depth", "#gone"), setValue("Vheight", "lengthValue", "35 mm")),
    );
    onshape.interfere({ on: isListRead, lose: "request" });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    yield* world.restart;
    yield* world.apply;
    assert.deepEqual(causesOf((yield* world.settled).state), [["Boss", null]]);
    yield* neverMerges(world);
  }),
);

scenario("R1 a 200 that changed nothing is caught by reading the branch", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({ on: isUpdate, answer: answersUnchanged(world) });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepEqual(state, {
      _tag: "failed",
      failure: {
        _tag: "stopped",
        reason: "unexpected-result",
        mismatch: {
          featureId: OnshapeFeatureId.make("Fillet"),
          name: "Fillet 1",
          field: "parameters.radius.expression",
          expected: "4 mm",
          actual: "3 mm",
        },
      },
    });
  }),
);

for (const body of [{}, { features: [] }]) {
  scenario(
    `R1 a 200 that does not show the edit counts as lost: ${JSON.stringify(body)}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(setValue("Fillet", "radius", "4 mm"));
        onshape.interfere({ on: isUpdate, answer: { status: 200, body } });
        yield* world.apply;
        const cutOff = yield* world.settled;
        assert.deepEqual(cutOff.state, { _tag: "interrupted", during: "applying" });
        const merged = yield* applyAndMerge(world);
        assert.strictEqual(merged.state._tag, "merged");
        assert.include(summary(onshape.main().studio.features), "Fillet 1 4 mm");
        // Nobody touched the old branch, so it went with the merge.
        assert.strictEqual(onshape.branches().length, 0);
      }),
  );
}

scenario("L5 M12 an old Discard dialog does not delete a branch made since", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({ on: isCreateBranch, lose: "request" });
    yield* world.apply;
    const beforeAnyBranch = yield* world.settled;
    onshape.interfere({ on: isUpdate, lose: "answer" });
    yield* world.apply;
    const asked = yield* world.settled;
    assert.strictEqual(yield* reasonOf(world.discardSeen(beforeAnyBranch)), "batch-changed");
    onshape.interfere({ on: isUpdate, lose: "answer" });
    yield* world.apply;
    const now = yield* world.settled;
    assert.deepEqual(now.state, asked.state);
    assert.strictEqual(yield* reasonOf(world.discardSeen(asked)), "batch-changed");
    assert.strictEqual(onshape.branches().length, 2);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("M12 Discard finds an edited branch that the user was never shown", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isCreateBranch, lose: "answer" });
    yield* world.apply;
    const asked = yield* world.settled;
    const [theirs] = onshape.branches();
    onshape.edit(theirs!.id, "Fillet to 9 mm", setValue("Fillet", "radius", "9 mm"));
    assert.strictEqual(yield* reasonOf(world.discard), "batch-changed");
    assert.strictEqual(onshape.branches().length, 1);
    assert.deepEqual((yield* world.read)!.replacedBranchIds, [theirs!.id], "now it is shown");
    assert.strictEqual(yield* reasonOf(world.discardSeen(asked)), "batch-changed");
    assert.strictEqual(onshape.branches().length, 1);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

const workInAnotherTab = (onshape: World["onshape"]) =>
  Effect.sync(() => onshape.branches().forEach(({ id }) => onshape.editElsewhere(id)));
/** Merges after main has moved, so that the first branch is replaced. Returns the branches left. */
const mergeAfterMainMoved = Effect.fn("mergeAfterMainMoved")(function* ({
  onshape,
  ...world
}: World) {
  const { branchWorkspaceId } = yield* world.settled;
  onshape.edit(onshape.mainId, "fillet radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
  yield* world.merge;
  assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
  yield* world.merge;
  yield* world.landed;
  yield* world.refreshed;
  return { first: branchWorkspaceId!, left: onshape.branches().map(({ id }) => id) };
});

scenario("M4 someone changes a size on the branch right after the last write", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Vheight", "lengthValue", "35 mm"));
    const other = setValue("Fillet", "radius", "9 mm");
    const edit = Effect.sync(() =>
      onshape.branches().forEach(({ id }) => onshape.edit(id, "fillet to 9 mm", other)),
    );
    onshape.interfere({ on: isUpdate, after: edit });
    yield* world.apply;
    assert.include(describeState((yield* world.settled).state), '"reason":"branch-changed"');
    assert.strictEqual(onshape.branches().length, 1);
  }),
);

scenario("M4 someone works in another tab of the branch right before its check", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({
      on: (call) => isVersionRead(call) && onshape.calls.some(isDeleteFeature),
      before: workInAnotherTab(onshape),
    });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "branch-changed" },
    });
    assert.strictEqual(onshape.branches().length, 1);
  }),
);

for (const [title, isTouched] of [
  ["", false],
  [", someone had worked in another tab, and Onshape does not name versions", true],
] as const) {
  scenario(`M12 main moves before the merge${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      if (isTouched) {
        onshape.keepVersionsQuiet();
        onshape.interfere({
          on: (call) =>
            call.path.endsWith("/currentmicroversion") && onshape.calls.some(isDeleteFeature),
          before: workInAnotherTab(onshape),
        });
      }
      yield* world.apply;
      const { first, left } = yield* mergeAfterMainMoved(world);
      assert.deepEqual(left, isTouched ? [first] : []);
    }),
  );
}

/** Every step is on the branch, and only the bar still has to go back to its end. */
const refuseLastMove = Effect.fn("refuseLastMove")(function* (world: World) {
  const { onshape } = world;
  world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
  let moves = 0;
  onshape.interfere({
    on: (call) => isBarMove(call) && ++moves === 2,
    fail: new OnshapeBlockedError({ reason: "limited" }),
  });
  yield* world.apply;
  assert.strictEqual((yield* world.settled).state._tag, "failed");
});

scenario("U1 GO the check moves the bar back, and the answer is lost", (world) =>
  Effect.gen(function* () {
    yield* refuseLastMove(world);
    world.onshape.interfere({ on: isBarMove, lose: "answer" });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

scenario("M4 the check cannot move the bar back, and someone works in another tab", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* refuseLastMove(world);
    onshape.interfere({ on: isBarMove, fail: new OnshapeBlockedError({ reason: "limited" }) });
    // Refused before it is sent, so the look before it is the last thing Weaver did.
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    yield* workInAnotherTab(onshape);
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "branch-changed" },
    });
  }),
);

scenario("GO the last move of the bar gets lost, and the user tries again at once", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
    let moves = 0;
    onshape.interfere({ on: (call) => isBarMove(call) && ++moves === 2, lose: "request" });
    yield* Effect.gen(function* () {
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      const request = onshape.calls.findLast(isBarMove)!;
      const calls = onshape.calls.length;
      yield* world.applyAtOnce;
      let seconds = 0;
      for (; onshape.calls.length === calls && seconds < 40; seconds += 1) {
        if (seconds === 29) onshape.arriveLate(request);
        yield* TestClock.adjust("1 second");
        // As slow as a save of Weaver's, so that it has its turn in every second.
        yield* Effect.promise(() =>
          NodeFS.promises.writeFile(`${world.file}.turn`, "", { flush: true }),
        );
      }
      assert.isAtLeast(seconds, 30, "looked before a late request can have arrived");
    }).pipe(Effect.provide(TestClock.layer()));
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
  }),
);

for (const isTouched of [false, true]) {
  scenario(
    `M4 the check runs into a limit${isTouched ? ", and someone works in another tab until the user goes on" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(everyKind);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          onshape.interfere({
            on: isListRead,
            fail: new OnshapeBlockedError({ reason: "limited" }),
          });
          yield* world.apply;
          assert.strictEqual((yield* world.settled).state._tag, "failed");
        }
        if (isTouched) yield* workInAnotherTab(onshape);
        yield* world.restart;
        yield* world.apply;
        const { state } = yield* world.settled;
        if (!isTouched) return assert.strictEqual(state._tag, "ready-to-merge");
        assert.deepEqual(state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "branch-changed" },
        });
      }),
  );
}

const isVersionRead = ({ path }: { readonly path: string }) =>
  path.endsWith("/currentmicroversion");

for (const isTouched of [false, true]) {
  const andThen = isTouched ? ", and someone works in another tab until the user goes on" : "";
  /** What someone did in the first branch stays there, and the user merges another one. */
  const mergesOnlyItsOwn = Effect.fn("mergesOnlyItsOwn")(function* (
    world: World,
    first: string | null,
  ) {
    const { state, branchWorkspaceId } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge");
    assert.strictEqual(branchWorkspaceId === first, !isTouched);
    const { left } = yield* mergeAfterMainMoved(world);
    assert.deepEqual(left, isTouched ? [first] : []);
  });

  scenario(`M12 only the last move of the bar is refused${andThen}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
      let moves = 0;
      onshape.interfere({ on: (call) => isBarMove(call) && ++moves === 2, fail: limited });
      yield* world.apply;
      const { state, branchWorkspaceId } = yield* world.settled;
      assert.strictEqual(state._tag, "failed");
      if (isTouched) yield* workInAnotherTab(onshape);
      yield* world.apply;
      yield* mergesOnlyItsOwn(world, branchWorkspaceId);
    }),
  );

  scenario(`M12 M4 the first look at the branch runs into a limit${andThen}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      onshape.interfere({
        on: (call) => isVersionRead(call) && onshape.calls.some(isDeleteFeature),
        fail: limited,
      });
      yield* world.apply;
      const { state, branchWorkspaceId } = yield* world.settled;
      assert.strictEqual(state._tag, "failed");
      if (isTouched) yield* workInAnotherTab(onshape);
      yield* world.restart;
      yield* world.apply;
      yield* mergesOnlyItsOwn(world, branchWorkspaceId);
    }),
  );

  scenario(
    `M12 M4 the bar is moved late, and the look after it runs into a limit${andThen}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
        let moves = 0;
        onshape.interfere({ on: (call) => isBarMove(call) && ++moves === 2, fail: limited });
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "failed");
        onshape.interfere({
          on: (call) => isVersionRead(call) && onshape.calls.filter(isBarMove).length === 3,
          fail: limited,
        });
        yield* world.apply;
        const { state, branchWorkspaceId } = yield* world.settled;
        assert.strictEqual(state._tag, "failed");
        if (isTouched) yield* workInAnotherTab(onshape);
        yield* world.apply;
        yield* mergesOnlyItsOwn(world, branchWorkspaceId);
      }),
  );
}

for (const isTouched of [false, true]) {
  scenario(
    `M12 M4 a limit right after the branch is made${isTouched ? ", and someone works in another tab until the user goes on" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(everyKind);
        const isLookAfter = ({
          method,
          path,
        }: {
          readonly method: string;
          readonly path: string;
        }) => method === "GET" && path.endsWith("/workspaces") && onshape.branches().length === 1;
        onshape.interfere({ on: isLookAfter, fail: limited });
        yield* world.apply;
        const { state, branchWorkspaceId } = yield* world.settled;
        assert.strictEqual(state._tag, "failed");
        assert.isNotNull(branchWorkspaceId);
        if (isTouched) yield* workInAnotherTab(onshape);
        yield* world.apply;
        const next = yield* world.settled;
        if (!isTouched) return assert.strictEqual(next.state._tag, "ready-to-merge");
        assert.deepEqual(next.state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "branch-changed" },
        });
      }),
  );
}

scenario(
  "GO only the answer to a look at the branch gets lost, so nothing is waited for",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
      onshape.interfere({
        on: (call) => isListRead(call) && onshape.calls.filter(isBarMove).length === 2,
        lose: "answer",
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      // With a wait for a late request, this takes longer than a scenario may.
      yield* world.applyAtOnce;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    }),
);

scenario("M12 R10 a new branch is edited before Weaver learns that it exists", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isCreateBranch, lose: "answer" });
    yield* world.apply;
    yield* world.settled;
    const [theirs] = onshape.branches();
    onshape.edit(theirs!.id, "Fillet to 9 mm", setValue("Fillet", "radius", "9 mm"));
    const edited = onshape.workspace(theirs!.id)!.microversion;
    const merged = yield* applyAndMerge(world);
    assert.strictEqual(merged.state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
    assert.strictEqual(onshape.workspace(theirs!.id)?.microversion, edited, "their work is gone");
    assert.deepEqual((yield* world.read)!.replacedBranchIds, [theirs!.id]);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("R7 a rollback bar that does not move is caught by reading the branch", (world) =>
  Effect.gen(function* () {
    world.change(addAfter("Sketch", extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
    world.onshape.interfere({
      on: (call) => call.path.endsWith("/rollback"),
      answer: { status: 200, body: {} },
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    assert.isFalse(world.onshape.calls.some(isMerge));
  }),
);

for (const isOldCopy of [false, true]) {
  scenario(
    `M10 main's rollback bar is not at the end, and a new feature goes in the middle${isOldCopy ? ", with a copy from before Weaver kept that" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.setRollback(onshape.mainId, 2);
        world.sync();
        if (isOldCopy) world.forgetBar();
        world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "rolled-back" },
        });
        assert.isFalse(onshape.calls.some((call) => isAdd(call) || isBarMove(call)));
      }),
  );
}

scenario("M10 a copy from before Weaver kept where the bar was costs one more list", (world) =>
  Effect.gen(function* () {
    world.forgetBar();
    world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(world.onshape.calls.filter(isListRead).length, 2);
  }),
);

scenario("M10 main's rollback bar is not at the end", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.setRollback(world.onshape.mainId, 2);
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepEqual(state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "rolled-back" },
    });
    assert.strictEqual(yield* reasonOf(world.merge), "batch-changed");
  }),
);

// Many places at once. Onshape allows about 90 moves of the bar.

const barMoves = ({ onshape }: World) => onshape.calls.filter(isBarMove).length;

for (const [title, change, moves] of [
  ["one place with two moves", addBetween(1), 2],
  ["20 places in one pass", addBetween(20), 21],
  ["80 places in one pass, the last one at the end", addBetween(80), 80],
  [
    "one block of 60 with two moves",
    (features: ReadonlyArray<OnshapeFeature>) => features.toSpliced(3, 0, ...row(60, "New")),
    2,
  ],
  [
    "edits, a block, a rename and deletes among 40 places",
    all(
      addBetween(40),
      setValue("Vheight", "lengthValue", "35 mm"),
      setValue("Old10", "depth", "3 mm"),
      setValue("Old39", "depth", "3 mm"),
      setValue("Old60", "depth", "3 mm"),
      addAfter("Old20", extrude("beside", "Beside", "Old20", "2 mm")),
      remove("Old50"),
      remove("Old70"),
      addLast(extrude("last", "Last", "new39", "2 mm")),
    ),
    41,
  ],
  [
    "everything after the last old feature without a move",
    (f: ReadonlyArray<OnshapeFeature>) => [...f, ...row(60, "New")],
    0,
  ],
] as const) {
  scenario(
    `RB sends ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(change);
        const wanted = summary(world.draft().workingFeatures);
        onshape.allowBarMoves(90);
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        assert.deepEqual(summary(onshape.main().studio.features), wanted);
        assert.strictEqual(barMoves(world), moves);
      }),
    longPart,
  );
}

for (const [left, isSent] of [
  [60, false],
  [61, true],
] as const) {
  scenario(
    `RB 60 places need 61 moves, and ${left} are left`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        // The first step is an edit far above the first new feature.
        world.change(all(addBetween(60), setValue("Vheight", "lengthValue", "35 mm")));
        onshape.allowBarMoves(left);
        yield* world.apply;
        const { state } = yield* world.settled;
        if (isSent) return assert.deepEqual(state, READY);
        assert.deepEqual(state, {
          _tag: "failed",
          failure: {
            _tag: "stopped",
            reason: "too-few-bar-moves",
            // Trying again first puts the bar back to the end.
            barMoves: { needed: 62, left: 59 },
          },
        });
        const changes = onshape.calls.filter((call) => isAdd(call) || isUpdate(call));
        assert.deepEqual(changes, [], "sent something for nothing");
        assert.strictEqual(barMoves(world), 1);
        // Finding out again costs one more.
        yield* world.apply;
        assert.include(describeState((yield* world.settled).state), "too-few-bar-moves");
        assert.strictEqual(barMoves(world), 2);
        // Later, when Onshape allows as many as the card said.
        onshape.allowBarMoves(62);
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      }),
    longPart,
  );
}

/** Someone has moved the fillet below the boss, so the new feature after it goes in further up. */
const dragFilletDown = ({ onshape }: World) =>
  onshape.edit(onshape.mainId, "drags the fillet to the end", (features) => [
    ...features.filter(({ featureId }) => featureId !== "Fillet"),
    ...features.filter(({ featureId }) => featureId === "Fillet"),
  ]);
const editsAroundFillet = all(
  setValue("Vheight", "lengthValue", "35 mm"),
  setValue("Fillet", "radius", "4 mm"),
  addAfter("Fillet", extrude("beside", "Beside", "Sketch", "1 mm")),
);

scenario("RB two edits before a new feature, one of them below it, take no extra trip", (world) =>
  Effect.gen(function* () {
    world.change(editsAroundFillet);
    dragFilletDown(world);
    // One to find out, one to the place, one to the end.
    world.onshape.allowBarMoves(3);
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
    assert.strictEqual(barMoves(world), 3);
  }),
);

scenario("RB trying again asks once, also when Onshape does not say how many are left", (world) =>
  Effect.gen(function* () {
    world.change(editsAroundFillet);
    dragFilletDown(world);
    world.onshape.allowBarMoves(2);
    yield* world.apply;
    assert.include(describeState((yield* world.settled).state), "too-few-bar-moves");
    world.onshape.allowBarMoves(Number.POSITIVE_INFINITY);
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(barMoves(world), 1 + 3);
  }),
);

scenario(
  "RB going on, only the second answer says that too few moves are left",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addBetween(30));
      onshape.allowBarMoves(5);
      yield* world.apply;
      assert.include(describeState((yield* world.settled).state), "too-few-bar-moves");
      onshape.allowBarMoves(Number.POSITIVE_INFINITY);
      onshape.interfere({ on: isBarMove, after: Effect.sync(() => onshape.allowBarMoves(1)) });
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.include(describeState(state), '"reason":"too-few-bar-moves"');
      assert.strictEqual(onshape.calls.filter(isAdd).length, 0);
    }),
  longPart,
);

scenario("RB AP what cannot be sent any more needs no moves of the bar", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        addAfter("Sketch", extrude("first", "First", "Sketch", "1 mm")),
        setValue("Fillet", "radius", "4 mm"),
        addAfter("Fillet", extrude("second", "Second", "first", "1 mm")),
      ),
    );
    onshape.interfere({ on: isAdd, answer: { status: 400, body: { message: "No." } } });
    onshape.interfere({ on: isUpdate, fail: limited });
    yield* world.apply;
    assert.include(describeState((yield* world.settled).state), "limited");
    // Enough to put the bar back to the end, and for nothing else.
    onshape.allowBarMoves(1);
    yield* world.apply;
    const { state } = yield* world.settled;
    const names = problemsOf(state).map(({ name }) => name);
    assert.sameMembers(names, ["First", "Second"]);
    assert.strictEqual(onshape.calls.filter(isUpdate).length, 2);
  }),
);

scenario("M10 a feature below main's bar is edited, and nothing is sent", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.setRollback(onshape.mainId, 2);
    world.sync();
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    assert.include(describeState((yield* world.settled).state), "rolled-back");
    assert.strictEqual(onshape.calls.filter(isUpdate).length, 0);
  }),
);

for (const [title, id] of [
  ["edited first", "Old0"],
  ["edited in between", "Old10"],
] as const) {
  scenario(
    `RB someone dragged a feature to the end of main, and it is ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(all(addBetween(30), setValue(id, "depth", "3 mm")));
        onshape.edit(onshape.mainId, "drags it to the end", (features) => [
          ...features.filter(({ featureId }) => featureId !== id),
          ...features.filter(({ featureId }) => featureId === id),
        ]);
        yield* world.apply;
        const { state, branchWorkspaceId } = yield* world.settled;
        // "New" on a feature that now comes later cannot work, and that is all that may fail.
        const { features } = onshape.workspace(branchWorkspaceId!)!.studio;
        assert.include(
          summary(features),
          `${id.replace("Old", "Old ")} 3 mm`,
          describeState(state),
        );
        assert.isFalse(
          state._tag === "failed" && state.failure._tag === "rejected",
          describeState(state),
        );
      }),
    longPart,
  );
}

scenario(
  "RB someone dragged the feature that is edited first to the end of main, and too few moves are left",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(addBetween(30), setValue("Old0", "depth", "3 mm")));
      onshape.edit(onshape.mainId, "drags it to the end", (features) => [
        ...features.filter(({ featureId }) => featureId !== "Old0"),
        ...features.filter(({ featureId }) => featureId === "Old0"),
      ]);
      onshape.allowBarMoves(20);
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.include(describeState(state), "too-few-bar-moves");
      const changes = onshape.calls.filter((call) => isAdd(call) || isUpdate(call));
      assert.deepEqual(changes, [], "sent something for nothing");
      assert.strictEqual(barMoves(world), 1);
    }),
  longPart,
);

scenario(
  "RB the bar stays before each new feature, so a block lands in the wrong order",
  (world) =>
    Effect.gen(function* () {
      world.change((features) => features.toSpliced(3, 0, ...row(60, "New")));
      world.onshape.leaveBarBeforeNew();
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
      assert.strictEqual(state.failure.mismatch?.field, null);
    }),
  longPart,
);

for (const [nth, lose] of [
  [1, "request"],
  [1, "answer"],
  [20, "request"],
  [20, "answer"],
  [41, "request"],
  [41, "answer"],
] as const) {
  scenario(
    `RB R9 the ${lose} of move ${nth} of 41 is lost`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(addBetween(40));
        const wanted = summary(world.draft().workingFeatures);
        let count = 0;
        onshape.interfere({ on: (call) => isBarMove(call) && ++count === nth, lose });
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "interrupted",
          during: "applying",
        });
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        assert.deepEqual(summary(onshape.main().studio.features), wanted);
      }),
    longPart,
  );
}

// Cut off at every single call

/** Clicks what a person would until the batch is merged, reading only what Weaver reports. */
const finish = Effect.fn("finish")(function* (world: World) {
  for (let click = 0; click < 8; click += 1) {
    const { state } = yield* world.settled;
    if (state._tag === "merged") return state;
    if (state._tag === "ready-to-merge") yield* world.merge;
    else if (state._tag === "merged-unverified") yield* world.merge;
    else if (state._tag === "interrupted" && state.during === "merging") yield* world.merge;
    else if (state._tag === "interrupted") yield* world.apply;
    else return assert.fail(describeState(state));
  }
  return assert.fail("never finished");
});

const withSizes = (onshape: World["onshape"]) =>
  onshape.editTable(onshape.main().id, SIZES, () => sizes);
const sizesIn = (world: World) =>
  world.onshape.main().tables[SIZES]?.map(({ name, expression }) => `${name} ${expression}`);
// A replied merge can still have taken a different parent or source. A later
// edit invalidates it too. Only the exact pair can supply the new copy.
for (const race of ["none", "before", "after", "branch"] as const)
  scenario(
    `Send adopts checked data with a shared size, move ${race}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.includeListVersions();
        world.changeVariable();
        const move = Effect.sync(() =>
          onshape.edit(
            race === "branch" ? onshape.branches()[0]!.id : onshape.mainId,
            "another edit",
            setValue("Boss", "depth", "9 mm"),
          ),
        );
        if (race !== "none")
          onshape.interfere({
            on: isMerge,
            ...(race === "after" ? { after: move } : { before: move }),
          });
        const merged = yield* applyAndMerge(world);
        const after = onshape.calls.slice(onshape.calls.findIndex(isMerge) + 1);
        const lists = after.filter(isListRead);
        const tables = after.filter(isTableRead);
        assert.lengthOf(lists, race === "none" ? 0 : race === "before" ? 2 : 1);
        assert.lengthOf(tables, race === "none" ? 0 : 1);
        const adopted = world.lastSent()?.merged;
        if (race !== "none") return assert.isUndefined(adopted);
        assert.strictEqual(adopted?.microversionId, onshape.main().microversion);
        assert.strictEqual(adopted?.batchId, merged.batchId);
        assert.strictEqual(adopted?.modelId, "what Onshape rebuilt");
        assert.strictEqual(adopted?.tabs[0]?.libraryVersion, 3200);
        assert.strictEqual(adopted?.variableStudios[0]?.variables[0]?.value, "50 mm, worked out");
      }),
    plate,
    withSizes,
  );

const previewed = (world: World) =>
  world.watch().pipe(
    Stream.map((state) => state.preview),
    Stream.filter((value) => value !== undefined),
    Stream.filter(
      (preview) => preview._tag !== "building" && !(preview._tag === "ready" && preview.checking),
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.timeout("6 seconds"),
  );

// Discard keeps the working files and revision. The timer must not recreate
// the workspace Send just removed, or start checking a superseded edit.
for (const action of ["Discard", "Send", "Undo", "Sync", "Close", "wait"]) {
  scenario(`Preview: P6 quiet timer after ${action}`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "106 mm"));
      yield* world.built(true);
      yield* world.checkDraft();
      const watching = yield* Effect.forkScoped(world.preview());
      yield* TestClock.adjust("8 seconds");
      assert.deepEqual(world.onshape.calls, []);
      if (action === "Send" || action === "Discard") {
        assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
        if (action === "Discard") yield* world.discard;
      } else if (action === "Undo") world.change(() => world.draft().baseFeatures);
      else if (action === "Sync") world.sync();
      else if (action === "Close") world.closePart();
      const calls = world.onshape.calls.length;
      const reads = world.sessionReads();
      yield* TestClock.adjust("2 seconds");
      if (action === "wait") {
        yield* world.observed().pipe(
          Stream.filter((p) => p?._tag === "ready"),
          Stream.runHead,
        );
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
        assert.lengthOf(world.onshape.calls.filter(isUpdate), 1);
        assert.isFalse(world.onshape.calls.some(isMerge));
      } else {
        yield* Fiber.join(watching);
        assert.lengthOf(world.onshape.calls, calls);
        assert.strictEqual(world.sessionReads(), reads);
        assert.lengthOf(world.onshape.branches(), action === "Send" ? 1 : 0);
      }
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

scenario("Preview: P6 quiet timer waits for sign-in across Send and Discard", (world) =>
  Effect.gen(function* () {
    yield* world.sessionStarted;
    world.change(setValue("Boss", "depth", "106 mm"));
    yield* world.built(true);
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.onRestart(
      Stream.fromEffect(
        Deferred.succeed(waiting, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(owner),
        ),
      ),
    );
    yield* world.checkDraft();
    const watching = yield* Effect.forkScoped(world.preview());
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.await(waiting);
    world.onRestart(Stream.make(owner));
    yield* applyAndSettle(world);
    yield* world.discard;
    const calls = world.onshape.calls.length;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(watching);
    assert.lengthOf(world.onshape.calls, calls);
    assert.lengthOf(world.onshape.branches(), 0);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

for (const when of ["before", "after"]) {
  scenario(
    `Preview: P6 quiet timer cancelled by Send, Discard ${when} wake, later viewer`,
    (world) =>
      Effect.gen(function* () {
        world.change(setValue("Boss", "depth", "106 mm"));
        yield* world.built();
        yield* world.checkDraft();
        const watching = yield* Effect.forkScoped(world.preview());
        yield* TestClock.adjust("8 seconds");
        yield* applyAndSettle(world);
        if (when === "before") yield* world.discard;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(watching);
        if (when === "after") yield* world.discard;
        assert.lengthOf(world.onshape.branches(), 0);
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
        const reopened = yield* Effect.forkScoped(previewed(world));
        yield* TestClock.adjust("1 second");
        assert.strictEqual((yield* Fiber.join(reopened))._tag, "ready");
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 2);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

// Close before the POST must prevent it. Once Onshape has the request,
// record its answer and retire the branch instead.
for (const when of ["before", "during"]) {
  scenario(`Preview: P6 quiet timer loses the draft ${when} the first write`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "106 mm"));
      yield* world.built(true);
      if (when === "before")
        world.holdSave(
          true,
          Effect.sync(() => world.holdSave(true, Effect.sync(world.closePart))),
        );
      else world.onshape.interfere({ on: isCreateBranch, after: Effect.sync(world.closePart) });
      yield* world.checkDraft();
      const watching = yield* Effect.forkScoped(world.preview());
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(watching);
      assert.isFalse(world.isPartOpen());
      if (when === "before") assert.deepEqual(world.onshape.calls, []);
      else assert.lengthOf(world.onshape.calls.filter(isDeleteBranch), 1);
      assert.lengthOf(world.onshape.branches(), 0);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

scenario(
  "Preview: P6 quiet timer loses the shared size while saving on a reused branch",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable("height", "24 mm");
      yield* world.built();
      yield* world.checkDraft();
      yield* TestClock.adjust("10 seconds");
      yield* world.preview();
      assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
      world.sync();
      world.changeVariable();
      yield* world.built();
      world.holdSave(
        true,
        Effect.sync(() => world.holdSave(true, Effect.sync(world.undoVariable))),
      );
      yield* world.checkDraft();
      const watching = yield* Effect.forkScoped(world.preview());
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(watching);
      assert.lengthOf(world.draft().variableChanges, 0);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(world.onshape.branches(), 0);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  plate,
  withSizes,
);

// An open viewer must neither suppress a complete edit's check nor start a
// duplicate for an incomplete one. A delayed save callback must not win.
for (const complete of [true, false]) {
  scenario(`Preview: P6 only the last agent edit with a panel (complete: ${complete})`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "6 mm"));
      const first = world.draft().revision;
      yield* world.checkDraft();
      yield* world.built(complete);
      const opened = yield* Deferred.make<void>();
      const panel = yield* world.watch().pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.filter((s) => !!s.verdict),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Deferred.await(opened);
      yield* TestClock.adjust("9 seconds");
      world.change(setValue("Fillet", "radius", "#missing"));
      const last = world.draft().revision;
      yield* world.checkDraft();
      yield* world.built(complete);
      yield* world.checkDraft(first);
      yield* TestClock.adjust("9 seconds");
      assert.deepEqual(world.onshape.calls, []);
      assert.isNull(yield* world.previewStatus());
      yield* TestClock.adjust("1 second");
      const verdict = Option.getOrThrow(yield* Fiber.join(panel)).verdict;
      assert.strictEqual(verdict?._tag, "disagrees");
      assert.strictEqual(verdict?.draftRevision, last);
      assert.deepEqual(yield* world.verdict(), verdict);
      world.change(setValue("Fillet", "radius", "3 mm"));
      yield* world.checkDraft();
      yield* world.built(complete);
      assert.isNull(yield* world.verdict());
      assert.deepEqual(yield* world.previous(last), verdict);
      assert.isNull(yield* world.previous(first));
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

// A late subscriber must receive the same failure without opening another branch,
// even when a complete local drawing would never request a preview.
for (const complete of [true, false]) {
  scenario(`Preview: P6 opening after a quiet refusal (complete: ${complete})`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "#missing"));
      yield* world.built(complete);
      yield* world.checkDraft();
      yield* TestClock.adjust("10 seconds");
      yield* world.observed().pipe(
        Stream.filter((p) => p?._tag === "failed"),
        Stream.runHead,
      );
      const calls = world.onshape.calls.length;
      const state = Option.getOrThrow(yield* world.watch().pipe(Stream.runHead));
      assert.strictEqual(state.preview?._tag, "failed");
      assert.deepEqual(state.verdict, yield* world.verdict());
      assert.strictEqual(world.onshape.calls.length, calls);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

// A successful check can fill in missing part or assembly geometry. Neither
// consumer should request another check or see the timer as progress.
scenario("Preview: P6 incomplete part and assembly share the quiet drawing", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    yield* world.checkDraft();
    const part = yield* world.watch().pipe(
      Stream.map((s) => s.preview),
      Stream.filter((p) => !!p),
      Stream.runHead,
      Effect.forkScoped,
    );
    const placed = yield* world.placementPreview().pipe(
      Stream.filter((p) => !!p),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* TestClock.adjust("9 seconds");
    assert.deepEqual(world.onshape.calls, []);
    yield* TestClock.adjust("1 second");
    const assembly = Option.getOrThrow(yield* Fiber.join(placed));
    assert.strictEqual(assembly?._tag, "ready");
    assert.deepEqual(Option.getOrThrow(yield* Fiber.join(part)), assembly);
    assert.isNull(yield* world.verdict());
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

// An unavailable check must not keep a later viewer from filling a gap.
// Back to draft can remove the checked model without changing the revision.
scenario("Preview: P6 signing in restores a missing quiet drawing", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    world.onRestart(Stream.make({ _tag: "signed-out" }));
    const reads = world.sessionReads();
    yield* world.checkDraft();
    yield* TestClock.adjust("11 seconds");
    yield* world.preview();
    assert.isAbove(world.sessionReads(), reads);
    assert.deepEqual(world.onshape.calls, []);
    assert.isNull(yield* world.previewStatus());
    world.onRestart(Stream.make(owner));
    const reopened = yield* previewed(world).pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* Fiber.join(reopened))._tag, "ready");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("5 seconds")),
);

// A sign-in retry may itself finish with an inconclusive feature state.
// Opening another viewer is not permission to keep repeating that edit.
scenario("Preview: P6 sign-in recovery stops on an unknown feature state", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({
      on: isUpdate,
      after: Effect.sync(() => world.onshape.hideState("Boss")),
    });
    yield* world.built();
    world.onRestart(Stream.make({ _tag: "signed-out" }));
    yield* world.checkDraft();
    yield* TestClock.adjust("11 seconds");
    assert.deepEqual(world.onshape.calls, []);
    yield* world.preview();
    world.onRestart(Stream.make(owner));
    assert.isNull(Option.getOrThrow(yield* world.preview()));
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    const calls = world.onshape.calls.length;
    assert.isNull(Option.getOrThrow(yield* world.preview()));
    assert.isNull(yield* world.verdict());
    assert.strictEqual(world.onshape.calls.length, calls);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("5 seconds")),
);

scenario("Preview: P6 Back to draft cannot replay a dropped quiet drawing", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    yield* world.checkDraft();
    yield* TestClock.adjust("10 seconds");
    const first = Option.getOrThrow(yield* world.placementPreview().pipe(Stream.runLast));
    if (first?._tag !== "ready") return assert.fail("missing quiet drawing");
    const sent = yield* applyAndSettle(world);
    assert.strictEqual(sent.batchId, first.batchId);
    assert.strictEqual(sent.state._tag, "ready-to-merge");
    yield* world.discard;
    assert.isNull(world.shape());
    const reopened = yield* previewed(world).pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 second");
    const next = yield* Fiber.join(reopened);
    if (next._tag !== "ready") return assert.fail(next._tag);
    assert.strictEqual(world.shape()?.batchId, next.batchId);
    assert.strictEqual(world.displayedModel(), next.modelId);
    assert.notStrictEqual(next.batchId, first.batchId);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("5 seconds")),
);

// The part finishing without a picture restarts assembly placement. This and
// another local result in the same viewer must not retry a refused request.
scenario(
  "Preview: P6 only a new assembly viewer can retry an unavailable check",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      const local = () =>
        world.built(false, {
          bodyPreview: true,
          modelId: "local",
          doubtful: [],
          features: [],
          leftOut: [],
          made: [{ partId: "Boss", name: "Boss", syncedPartId: "Boss" }],
        });
      yield* local();
      const requests = yield* Queue.unbounded<void>();
      const finished = yield* Queue.unbounded<void>();
      // As in CadPlacedDrawing.withDraft, each unmatched local picture asks
      // for placement again, even though the part viewer remains open.
      const open = () =>
        world.watch().pipe(
          Stream.switchMap(({ preview }) =>
            preview
              ? Stream.empty
              : world
                  .placementPreview()
                  .pipe(
                    Stream.onStart(Queue.offer(requests, undefined)),
                    Stream.onEnd(Queue.offer(finished, undefined)),
                  ),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
      for (let i = 0; i < 4; i++)
        world.onshape.interfere({ on: isCreateBranch, answer: { status: 403, body: {} } });
      yield* world.checkDraft();
      const viewer = yield* open();
      yield* Queue.take(requests);
      yield* TestClock.adjust("10 seconds");
      yield* Queue.take(finished);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      yield* Queue.clear(finished);
      yield* local();
      yield* Queue.take(finished);
      yield* Fiber.interrupt(viewer);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      yield* Queue.clear(finished);
      const reopened = yield* open();
      yield* Queue.take(finished);
      yield* Fiber.interrupt(reopened);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 2);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  plate,
  withSizes,
);

// Closing a listener cannot swallow a quiet refusal. A listener that stays
// must use the same check even if it asked before the refusal was known.
for (const close of [false, true]) {
  scenario(`Preview: P6 opening a panel mid-check keeps one refusal (close: ${close})`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "#missing"));
      yield* world.built();
      const checking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isListRead,
        before: Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* world.checkDraft();
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(checking);
      const opened = yield* Deferred.make<void>();
      const panel = yield* world.watch().pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.filter((s) => !!s.verdict),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Deferred.await(opened);
      if (close) yield* Fiber.interrupt(panel);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      if (!close)
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(panel)).verdict?._tag, "disagrees");
      yield* world.observed().pipe(
        Stream.filter((p) => p?._tag === "failed"),
        Stream.runHead,
      );
      assert.strictEqual((yield* world.verdict())?._tag, "disagrees");
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

scenario("Preview: P6 only the last quiet agent edit is checked without a panel", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(true);
    yield* world.checkDraft();
    yield* TestClock.adjust("9 seconds");
    world.change(setValue("Fillet", "radius", "#missing"));
    yield* world.built(true);
    const started = yield* Deferred.make<void>();
    world.onshape.interfere({ on: isCreateBranch, before: Deferred.succeed(started, undefined) });
    yield* world.checkDraft();
    yield* TestClock.adjust("9 seconds");
    assert.deepEqual(world.onshape.calls, []);
    assert.isNull(yield* world.verdict());
    yield* TestClock.adjust("1 second");
    yield* Deferred.await(started);
    yield* world.observed().pipe(
      Stream.filter((p) => p?._tag === "failed"),
      Stream.runHead,
    );
    const verdict = yield* world.verdict();
    if (verdict?._tag !== "disagrees") return assert.fail("Missing refusal");
    assert.strictEqual(verdict.draftRevision, world.draft().revision);
    assert.deepEqual(
      verdict.causes.map((c) => c._tag === "failed" && c.problem.name),
      ["Fillet 1"],
    );
    assert.deepEqual(yield* world.verdict(), verdict);
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    world.change(setValue("Fillet", "radius", "1 mm"));
    assert.isNull(yield* world.verdict());
  }).pipe(Effect.provide(TestClock.layer())),
);

// A quiet check is not a panel. Its progress and access failures must not
// make a tool wait or blame a feature whose state was simply unavailable.
scenario("Preview: P6 quiet progress and access errors stay silent", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.onshape.interfere({
      on: isCreateBranch,
      before: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      answer: { status: 403, body: {} },
    });
    yield* world.checkDraft();
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.await(started);
    const seen = yield* world
      .previewStatus()
      .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    assert.isNull(seen);
    yield* TestClock.adjust("1 second");
    assert.isNull(yield* world.previewStatus());
    assert.isNull(yield* world.verdict());
  }).pipe(Effect.provide(TestClock.layer())),
);

scenario("Preview: P6 no state is not a confirmed refusal", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({
      on: isUpdate,
      after: Effect.sync(() => world.onshape.hideState("Boss")),
    });
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "failed");
    assert.isNull(yield* world.verdict());
  }),
);

scenario("Preview: P6 a quiet unchanged draft stays local", (world) =>
  Effect.gen(function* () {
    yield* world.built(true);
    yield* world.checkDraft();
    yield* TestClock.adjust("12 seconds");
    assert.deepEqual(world.onshape.calls, []);
    assert.isNull(yield* world.verdict());
  }).pipe(Effect.provide(TestClock.layer())),
);

scenario("Preview: an agent follows the panel even when its local answer arrives first", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "#missing"));
    yield* world.rebuilding();
    const open = yield* Deferred.make<void>();
    const panel = yield* world.watch().pipe(
      Stream.tap(() => Deferred.succeed(open, undefined)),
      Stream.filter(({ preview }) => preview?._tag === "failed"),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Deferred.await(open);
    const local: CadLocalResult = {
      draftRevision: world.draft().revision,
      features: [],
      leftOut: [],
      modelId: null,
      stop: { featureId: null, reason: "not-supported", message: "No local picture" },
    };
    assert.strictEqual((yield* world.previewStatus(local))?._tag, "building");
    yield* world.built();
    yield* Fiber.join(panel).pipe(Effect.timeout("6 seconds"));
    assert.strictEqual((yield* world.previewStatus(local))?._tag, "failed");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }),
);

scenario("Preview: an agent sees the assembly fallback failure with the editable id", (world) =>
  Effect.gen(function* () {
    world.change(addLast(extrude("post", "Post", "Sketch", "999 mm")));
    yield* world.built(true);
    const listening = yield* Deferred.make<void>();
    yield* world.watch().pipe(
      Stream.tap(() => Deferred.succeed(listening, undefined)),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Deferred.await(listening);
    const result = Option.getOrThrow(yield* world.preview());
    assert.strictEqual(result?._tag, "failed");
    const seen = yield* world.previewStatus();
    if (seen?._tag !== "failed") return assert.fail("Missing fallback refusal");
    assert.include(seen.problems[0], { featureId: OnshapeFeatureId.make("post"), name: "Post" });
  }),
);

scenario("Preview: an agent sees a branch refusal hidden by a complete local drawing", (world) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const complete = yield* Deferred.make<void>();
    world.change(setValue("Boss", "depth", "6 mm"));
    world.onshape.interfere({
      on: isCreateBranch,
      before: Deferred.await(release),
      answer: { status: 403, body: {} },
    });
    yield* world.rebuilding("incomplete");
    yield* world.watch().pipe(
      Stream.tap(({ preview, rebuilding }) => {
        if (rebuilding !== null && preview?._tag === "building") return world.built(true);
        if (rebuilding === null && preview?._tag === "building")
          return Deferred.succeed(release, undefined);
        if (rebuilding === null && !preview) return Deferred.succeed(complete, undefined);
        return Effect.void;
      }),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Deferred.await(complete).pipe(Effect.timeout("5 seconds"));
    assert.strictEqual((yield* world.previewStatus())?._tag, "unavailable");
    assert.isNull(yield* world.verdict());
  }),
);

const withRefusedPost = (world: World, depth = "4 mm") => {
  world.change(
    all(
      addLast(extrude("base", "Base", "Sketch", depth)),
      addLast(extrude("post", "Post", "Sketch", "8 mm")),
      addLast(extrude("cap", "Cap", "post", "1 mm")),
    ),
  );
  refuseAdd(world, "Post");
};

for (const slow of ["features", "geometry", "named body"] as const)
  scenario(`Preview: checked partial drawing keeps the refusal (${slow})`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      withRefusedPost(world);
      const release = yield* Deferred.make<void>();
      if (slow === "named body") world.look(lookOf("base", { name: "Mount" }));
      else if (slow === "geometry")
        onshape.interfere({ on: isFaces, before: Deferred.await(release) });
      else {
        onshape.interfere({ on: isFaces, after: Deferred.succeed(release, undefined) });
        onshape.interfere({ on: isListRead, after: Deferred.await(release) });
      }
      yield* world.built();
      const drawing = yield* world.watch().pipe(
        Stream.map(({ preview }) => preview),
        Stream.tap((preview) =>
          Effect.gen(function* () {
            assert.notStrictEqual(preview?._tag, "ready");
            if (preview?._tag !== "failed") return;
            assert.include(preview.problems[0], { name: "Post", reason: "No such option" });
            assert.strictEqual((yield* world.previewStatus())?._tag, "failed");
            yield* Deferred.succeed(release, undefined);
          }),
        ),
        Stream.filter((preview) => preview?._tag === "failed" && !!preview.partial),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("5 seconds"),
      );
      if (drawing?._tag !== "failed" || !drawing.partial) return assert.fail("missing drawing");
      assert.strictEqual(drawing.partial.modelId, "what Onshape rebuilt");
      assert.strictEqual(drawing.partial.omitted, 2);
      assert.deepEqual(onshape.calls.filter(isAdd).map(addedName), ["Base", "Post"]);
      assert.strictEqual(onshape.branches()[0]!.studio.features.at(-1)?.name, "Base");
      assert.isTrue(onshape.calls.some(isListRead));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(world.tryMerge(drawing.partial.batchId))));
      assert.isNull(yield* world.read);
      refuseAdd(world, "Post");
      const sent = yield* applyAndSettle(world);
      assert.notStrictEqual(sent.batchId, drawing.partial.batchId);
      assert.strictEqual(sent.state._tag, "failed");
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
      yield* neverMerges(world);
    }),
  );

scenario("Preview: Back to draft keeps a checked partial drawing for the same refusal", (world) =>
  Effect.gen(function* () {
    withRefusedPost(world);
    yield* world.built();
    let sent = false;
    const shown = yield* world.watch().pipe(
      Stream.map(({ preview }) => preview),
      Stream.filter((preview) => preview?._tag === "failed"),
      Stream.filter((preview) => sent || !!preview.partial),
      Stream.tap(() =>
        Effect.gen(function* () {
          if (sent) return;
          sent = true;
          refuseAdd(world, "Post");
          assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
          yield* world.discard;
        }),
      ),
      Stream.take(2),
      Stream.runCollect,
      Effect.timeout("6 seconds"),
    );
    assert.isDefined(shown[0]?.partial);
    assert.deepEqual(shown[1]?.partial, shown[0]?.partial);
    assert.isFalse(world.onshape.calls.some(isMerge));
  }),
);

for (const action of ["Send", "edit"] as const)
  scenario(`Preview: ${action} can leave a refused preview behind while geometry loads`, (world) =>
    Effect.gen(function* () {
      withRefusedPost(world);
      const refused = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isFaces,
        before: Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))),
      });
      yield* world.built();
      const watching = yield* world.watch().pipe(
        Stream.tap(({ preview }) =>
          preview?._tag === "failed" ? Deferred.succeed(refused, undefined) : Effect.void,
        ),
        Stream.filter(({ preview }) => preview?._tag === "ready"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Deferred.await(refused).pipe(Effect.timeout("6 seconds"));
      if (action === "Send") {
        refuseAdd(world, "Post");
        const sent = yield* applyAndSettle(world).pipe(Effect.timeout("6 seconds"));
        assert.strictEqual(sent.state._tag, "failed");
        yield* Deferred.await(cancelled).pipe(Effect.timeout("3 seconds"));
        assert.strictEqual((yield* world.previewStatus())?._tag, "failed");
        yield* Fiber.interrupt(watching);
        yield* neverMerges(world);
      } else {
        world.change(setValue("Boss", "depth", "7 mm"));
        yield* world.built();
        const next = Option.getOrThrow(
          yield* Fiber.join(watching).pipe(Effect.timeout("6 seconds")),
        );
        assert.strictEqual(next.preview?.draftRevision, world.draft().revision);
        yield* Deferred.await(cancelled).pipe(Effect.timeout("3 seconds"));
      }
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 2);
    }),
  );

scenario(
  "Preview: a refused preview with a broken earlier feature has no partial drawing",
  (world) =>
    Effect.gen(function* () {
      withRefusedPost(world, "999 mm");
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "failed") return assert.fail(shown._tag);
      assert.notProperty(shown, "partial");
      assert.includeMembers(
        shown.problems.map(({ name }) => name),
        ["Post", "Base"],
      );
    }),
);

scenario("Preview: an agent follows a refusal without starting a second branch", (world) =>
  Effect.gen(function* () {
    world.change(addLast(extrude("post", "Post", "Sketch", "8 mm")));
    refuseAdd(world, "Post");
    yield* world.built();
    const answer = yield* previewed(world);
    if (answer._tag !== "failed") return assert.fail(answer._tag);
    assert.include(answer.problems[0], { name: "Post", reason: "No such option" });
    assert.notProperty(answer, "partial");
    const calls = world.onshape.calls.length;
    assert.deepEqual(yield* world.previewStatus(), answer);
    world.change(setValue("Boss", "depth", "6 mm"));
    assert.isNull(yield* world.previewStatus());
    assert.strictEqual(world.onshape.calls.length, calls);
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }),
);

scenario(
  "Preview: an incomplete rebuild of a shared value has a shape but no Send or Merge",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "ready") return assert.fail(shown._tag);
      assert.strictEqual(shown.modelId, "what Onshape rebuilt");
      assert.deepEqual(shown.partIds, ["Extrude/1+0", "Boss"]);
      assert.strictEqual(world.onshape.calls.filter(isTableWrite).length, 1);
      assert.strictEqual(world.onshape.branches().length, 1);
      assert.include(world.onshape.branches()[0]!.name, "preview");
      assert.deepEqual(world.onshape.main().tables[SIZES], sizes);
      assert.isNull(yield* world.read);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(world.tryMerge(shown.batchId))));
      assert.deepEqual(yield* previewed(world), shown);
      assert.strictEqual(world.onshape.calls.filter(isCreateBranch).length, 1);
    }),
  plate,
  withSizes,
);

scenario("Preview: a transient viewer makes no calls on a complete or unchanged draft", (world) =>
  Effect.gen(function* () {
    yield* world.built();
    const heard = yield* world.watch().pipe(Stream.take(1), Stream.runCollect);
    assert.isUndefined(heard[0]?.preview);
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(true);
    const complete = yield* world.watch().pipe(Stream.take(1), Stream.runCollect);
    assert.isUndefined(complete[0]?.preview);
    assert.deepEqual(world.onshape.calls, []);
  }),
);

// A comparison belongs to the check, not its viewers. It must neither delay
// the fallback drawing nor run again for the second panel.
scenario("Preview: P8 two viewers share the agent's comparison without waiting for it", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    const draftRevision = world.draft().revision;
    const models = { localModelId: "here", onshapeModelId: "what Onshape rebuilt" };
    const verdict: CadDraftVerdict = {
      _tag: "disagrees",
      draftRevision,
      models,
      causes: [{ _tag: "different", name: "Boss", partId: "boss", off: 0.001 }],
    };
    world.comparing.verdict = verdict;
    const release = yield* Deferred.make<void>();
    world.comparing.meanwhile = Deferred.await(release);
    yield* world.checkDraft();
    yield* world.built(true);
    const shown = yield* Queue.unbounded<void>();
    const open = () =>
      world.watch().pipe(
        Stream.tap((state) => {
          assert.notStrictEqual(state.preview?._tag, "building");
          assert.strictEqual(state.result?.modelId, models.localModelId);
          return state.preview?._tag === "ready" && !state.preview.checking && !state.verdict
            ? Queue.offer(shown, undefined)
            : Effect.void;
        }),
        Stream.filter((state) => !!state.verdict),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped,
      );
    const first = yield* open();
    const second = yield* open();
    yield* TestClock.adjust("10 seconds");
    yield* Queue.take(shown);
    yield* Queue.take(shown);
    assert.isNull(yield* world.verdict());
    yield* Deferred.succeed(release, undefined);
    assert.deepEqual((yield* Fiber.join(first)).verdict, verdict);
    assert.deepEqual((yield* Fiber.join(second)).verdict, verdict);
    assert.deepEqual(yield* world.verdict(), verdict);
    // The worker can withdraw this drawing without the user editing the draft.
    yield* world.built(false);
    assert.isNull(yield* world.verdict());
    assert.lengthOf(world.comparing.pictures, 1);
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

// A headless save can reach the branch before the worker finishes the local
// shape. A newer revision must cancel the pending comparison.
for (const newer of [false, true]) {
  scenario(
    `Preview: P8 the local drawing arrives last without a panel (newer: ${newer})`,
    (world) =>
      Effect.gen(function* () {
        world.change(setValue("Boss", "depth", "6 mm"));
        const draftRevision = world.draft().revision;
        const compared = yield* Deferred.make<void>();
        const verdict: CadDraftVerdict = {
          _tag: "agrees",
          draftRevision,
          models: { localModelId: "here", onshapeModelId: "what Onshape rebuilt" },
        };
        world.comparing.verdict = verdict;
        world.comparing.meanwhile = Deferred.succeed(compared, undefined).pipe(Effect.asVoid);
        yield* world.rebuilding();
        yield* world.checkDraft();
        yield* TestClock.adjust("10 seconds");
        const checked = Option.getOrThrow(yield* world.preview());
        assert.strictEqual(checked?._tag, "ready");
        assert.isNull(yield* world.verdict());
        if (newer) {
          world.change(setValue("Boss", "depth", "7 mm"));
          yield* world.checkDraft();
        }
        yield* world.built(true);
        if (!newer) yield* Deferred.await(compared);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* world.verdict(), newer ? null : verdict);
        assert.lengthOf(world.comparing.pictures, newer ? 0 : 1);
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

scenario("Preview: P8 local geometry stays available through one late disagreement", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(true);
    const draftRevision = world.draft().revision;
    const models = { localModelId: "here", onshapeModelId: "what Onshape rebuilt" };
    const verdict: CadDraftVerdict = {
      _tag: "disagrees",
      draftRevision,
      models,
      causes: [{ _tag: "different", name: "Boss", partId: "boss", off: 0.001 }],
    };
    world.comparing.verdict = verdict;
    const release = yield* Deferred.make<void>();
    world.comparing.meanwhile = Deferred.await(release);
    const shown = yield* Deferred.make<void>();
    const opened = yield* Deferred.make<void>();
    const panel = yield* world.watch().pipe(
      Stream.tap((state) => {
        assert.strictEqual(state.result?.modelId, "here");
        assert.notStrictEqual(state.preview?._tag, "building");
        if (!state.verdict && state.preview?._tag === "ready" && !state.preview.checking)
          return Deferred.succeed(shown, undefined);
        return Deferred.succeed(opened, undefined);
      }),
      Stream.filter((s) => !!s.verdict),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Deferred.await(opened);
    yield* TestClock.adjust("11 seconds");
    yield* Deferred.await(shown);
    assert.isNull(yield* world.verdict());
    yield* world.built(true);
    yield* Deferred.succeed(release, undefined);
    assert.deepEqual(Option.getOrThrow(yield* Fiber.join(panel)).verdict, verdict);
    assert.deepEqual(yield* world.verdict(), verdict);
    assert.lengthOf(world.comparing.pictures, 1);
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    world.change(setValue("Boss", "depth", "7 mm"));
    assert.isNull(yield* world.verdict());
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

scenario(
  "Preview: compare a synced-body drawing when the exact shape arrives, without a size verdict",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built(false, {
        bodyPreview: true,
        modelId: "interim",
        made: [],
        doubtful: [],
        features: [],
        leftOut: [],
      });
      const preview = yield* previewed(world);
      if (preview._tag !== "ready") return assert.fail(preview._tag);
      assert.lengthOf(world.comparing.pictures, 1);
      assert.strictEqual(world.comparing.pictures[0]?.result.partly?.modelId, "interim");
      assert.strictEqual(world.comparing.pictures[0]?.preview.modelId, preview.modelId);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }),
);

// An inconclusive comparison can retry on a later event, but a stream of updates must not loop.
scenario("Preview: retry an inconclusive body comparison only once", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    const update = world.built(false, {
      bodyPreview: true,
      modelId: "interim",
      made: [],
      doubtful: [],
      features: [],
      leftOut: [],
    });
    yield* update;
    yield* world.watch().pipe(
      Stream.filter(({ preview }) => preview?._tag === "ready" && !preview.checking),
      Stream.take(3),
      Stream.runForEach(() => Effect.yieldNow.pipe(Effect.andThen(update))),
      Effect.timeout("6 seconds"),
    );
    assert.lengthOf(world.comparing.pictures, 2);
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }),
);

scenario("Preview: a probable drawing still needs an Onshape check", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(false, {
      level: "probable",
      modelId: "built",
      made: [{ partId: "one", name: "Plate", syncedPartId: "original" }],
      doubtful: [],
      features: [],
      leftOut: [],
    });
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    assert.isFalse(world.onshape.calls.some(isMerge));
  }),
);

scenario("Preview: only the changes missing from a partial drawing need Onshape", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    const solid = { partId: "one", name: "Plate" };
    const partial = { modelId: "built", made: [solid], doubtful: [], features: [], leftOut: [] };
    yield* world.built(false, partial);
    const heard = yield* world.watch().pipe(Stream.take(1), Stream.runCollect);
    assert.isUndefined(heard[0]?.preview);
    assert.deepEqual(world.onshape.calls, []);
    yield* world.built(false, { ...partial, doubtful: [{ ...solid, partId: "two" }] });
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    world.change(setValue("Boss", "depth", "7 mm"));
    yield* world.built(false, { ...partial, missesParts: true });
    const states = yield* world.watch().pipe(Stream.take(2), Stream.runCollect);
    assert.isDefined(
      states[0]?.preview?._tag === "building" ? states[0].preview.estimateSeconds : undefined,
    );
    assert.strictEqual(states[1]?.preview?._tag, "ready");
    assert.lengthOf(world.onshape.calls.filter(isUpdate), 2);
    assert.lengthOf(world.onshape.branches(), 1);
  }),
);

// An early local answer returns before any branch request. Undo during typing leaves Onshape untouched.
scenario("Preview: early rebuild ends locally before typing settles", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.rebuilding("incomplete");
    const rebuilding = yield* Deferred.make<void>();
    const watching = yield* world.watch().pipe(
      Stream.runForEach(() => Deferred.succeed(rebuilding, undefined)),
      Effect.forkScoped,
    );
    yield* Deferred.await(rebuilding);
    yield* TestClock.adjust("500 millis");
    yield* world.built(true);
    yield* TestClock.adjust("4 seconds");
    yield* Fiber.interrupt(watching);
    assert.deepEqual(world.onshape.calls, []);
  }).pipe(Effect.provide(TestClock.layer())),
);

// Both automatic previews share the same quiet time. A slow rebuild
// already waited 650 ms, an unmatched assembly asks directly.
for (const kind of ["placement", "size", "feature"] as const) {
  const slow = kind !== "placement";
  const undoWindow = kind === "feature" ? 1100 : 1050;
  scenario(
    `Preview: a saved ${kind} gives Undo time before remote work`,
    (world) =>
      Effect.gen(function* () {
        if (slow) world.change(setValue("Boss", "depth", "6 mm"));
        if (kind === "feature") world.immediateFeature();
        else {
          world.changeVariable();
          world.immediateSize();
        }
        yield* world.rebuilding("incomplete");
        const requests = slow
          ? world.watch().pipe(Stream.map((s) => s.preview ?? null))
          : world.placementPreview();
        const building = yield* Deferred.make<void>();
        const seen = yield* Deferred.make<void>();
        // Recovery subscribes once on startup, independently of any preview.
        yield* world.sessionStarted;
        const reads = world.sessionReads();
        const watch = yield* requests.pipe(
          Stream.runForEach((p) =>
            Deferred.succeed(p?._tag === "building" ? building : seen, undefined),
          ),
          Effect.forkScoped,
        );
        if (slow) {
          yield* Deferred.await(seen);
          yield* TestClock.adjust("650 millis");
        }
        yield* Deferred.await(building);
        yield* TestClock.adjust(undoWindow - (slow ? 650 : 0) - 1);
        assert.strictEqual(world.sessionReads(), reads);
        if (kind === "feature") world.change(() => world.draft().baseFeatures);
        else world.undoVariable();
        yield* world.built(true);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.interrupt(watch);
        assert.deepEqual(world.onshape.calls, []);
        if (kind === "feature") {
          world.change(setValue("Boss", "depth", "6 mm"));
          world.immediateFeature();
        } else {
          world.changeVariable();
          world.immediateSize();
        }
        const started = yield* Deferred.make<void>();
        const next = yield* world.placementPreview().pipe(
          Stream.tap(() => Deferred.succeed(started, undefined)),
          Stream.runLast,
          Effect.forkScoped,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(undoWindow);
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(next))?._tag, "ready");
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
    plate,
    withSizes,
  );
}

// The first read completes 900 ms into the next edit. It must still own the branch
// whether the panel receives the new revision immediately or after the old debounce.
for (const immediate of [false, true]) {
  scenario(
    `Preview: a second depth reuses the first check across the feature delay (immediate: ${immediate})`,
    (world) =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const building = yield* Deferred.make<void>();
        const newer = yield* Deferred.make<void>();
        world.onshape.interfere({
          on: isFaces,
          after: Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
        });
        world.change(setValue("Boss", "depth", "6 mm"));
        const first = yield* world.placementPreview().pipe(
          Stream.tap(() => Deferred.succeed(building, undefined)),
          Stream.runLast,
          Effect.forkScoped,
        );
        yield* Deferred.await(building);
        yield* TestClock.adjust("650 millis");
        yield* Deferred.await(reading);
        world.change(setValue("Boss", "depth", "7 mm"));
        if (immediate) world.immediateFeature();
        else yield* TestClock.adjust("450 millis");
        yield* world.built();
        const done = yield* world.watch().pipe(
          Stream.tap(({ preview }) =>
            preview?._tag === "building" ? Deferred.succeed(newer, undefined) : Effect.void,
          ),
          Stream.filter(({ preview }) => preview?._tag === "ready"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(newer);
        yield* TestClock.adjust(immediate ? "900 millis" : "450 millis");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* TestClock.adjust("200 millis");
        const answer = Option.getOrThrow(yield* Fiber.join(done));
        assert.strictEqual(answer.preview?.draftRevision, world.draft().revision);
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
        assert.lengthOf(world.onshape.calls.filter(isFaces), 2);
        assert.lengthOf(world.onshape.calls.filter(isUpdate), 2);
        assert.isFalse(world.onshape.calls.some(isDeleteBranch));
        assert.isFalse(world.onshape.calls.some(isMerge));
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("8 seconds")),
  );
}

// A slow local build must not hold up the exact preview. A late local answer, even
// a complete one, must neither cancel the branch already in use nor start another.
for (const original of ["incomplete", "unknown"] as const) {
  scenario(`Preview: start during a slow rebuild with an ${original} original`, (world) =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isFaces,
        after: Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.rebuilding(original);
      const first = Option.getOrThrow(yield* world.watch().pipe(Stream.runHead));
      assert.isUndefined(first.preview);
      assert.notProperty(first, "original");
      const local = yield* Deferred.make<void>();
      const done = yield* world.watch().pipe(
        Stream.tap((state) =>
          state.rebuilding === null ? Deferred.succeed(local, undefined) : Effect.void,
        ),
        Stream.filter((state) => state.preview?._tag === "ready"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Deferred.await(reading).pipe(Effect.timeout("6 seconds"));
      yield* world.built(original === "unknown");
      yield* Deferred.await(local).pipe(Effect.timeout("2 seconds"));
      yield* Deferred.succeed(release, undefined);
      const state = Option.getOrThrow(yield* Fiber.join(done).pipe(Effect.timeout("2 seconds")));
      assert.strictEqual(state.preview?.draftRevision, world.draft().revision);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }),
  );
}

// A late full drawing resolves a missing preview, but cannot explain away a rejected feature.
for (const refusal of ["branch", "feature"] as const) {
  scenario(`Preview: a complete local result after Onshape refuses the ${refusal}`, (world) =>
    Effect.gen(function* () {
      if (refusal === "branch") {
        world.onshape.interfere({ on: isCreateBranch, answer: { status: 403, body: {} } });
        world.change(setValue("Boss", "depth", "6 mm"));
      } else {
        world.change(setValue("Fillet", "radius", "#missing"));
      }
      yield* world.rebuilding("unknown");
      const answer = yield* world.watch().pipe(
        Stream.tap(({ rebuilding, preview }) => {
          if (rebuilding === null || !preview || preview._tag === "building") return Effect.void;
          assert.strictEqual(preview._tag, refusal === "branch" ? "unavailable" : "failed");
          return world.built(true);
        }),
        Stream.filter(({ rebuilding }) => rebuilding === null),
        Stream.runHead,
        Effect.timeout("6 seconds"),
      );
      assert.strictEqual(
        Option.getOrThrow(answer).preview?._tag,
        refusal === "branch" ? undefined : "failed",
      );
    }),
  );
}

scenario(
  "Preview: an unknown original gives a quick complete edit time to finish locally",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.rebuilding("unknown");
      const watching = yield* world.watch().pipe(Stream.runDrain, Effect.forkScoped);
      yield* TestClock.adjust("2 seconds");
      world.change(setValue("Boss", "depth", "7 mm"));
      yield* world.rebuilding("unknown");
      yield* TestClock.adjust("2 seconds");
      yield* world.built(true);
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.interrupt(watching);
      assert.deepEqual(world.onshape.calls, []);
    }).pipe(Effect.provide(TestClock.layer())),
);

// A late original model restarts the local worker, even though the draft is unchanged.
// The exact shape must arrive while that worker is still busy and survive its late reply.
scenario(
  "Preview: restarting the local worker cannot hold up a picture of the same edit",
  (world) =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const restarted = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isFaces,
        after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const revision = world.draft().revision;
      const held = yield* world.watch().pipe(
        Stream.tap((state) => {
          if (state.rebuilding !== revision) return Effect.void;
          assert.strictEqual(state.result, null);
          if (state.preview?._tag === "ready") return Deferred.succeed(ready, undefined);
          assert.strictEqual(state.preview?._tag, "building");
          return Deferred.succeed(restarted, undefined);
        }),
        Stream.filter((state) => state.rebuilding === null && state.preview?._tag === "ready"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      yield* world.rebuilding();
      yield* Deferred.await(restarted).pipe(Effect.timeout("2 seconds"));
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(ready).pipe(Effect.timeout("2 seconds"));
      yield* world.built();
      const final = Option.getOrThrow(yield* Fiber.join(held).pipe(Effect.timeout("2 seconds")));
      assert.strictEqual(final.preview?.draftRevision, revision);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
    }),
);

scenario("Preview: Back to draft keeps the failed check without another branch", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "#missing"));
    const { state } = yield* applyAndSettle(world);
    if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed")
      return assert.fail(state._tag);
    yield* world.discard;
    const calls = world.onshape.calls.length;
    yield* world.built();
    const refused = {
      _tag: "failed" as const,
      draftRevision: world.draft().revision,
      problems: state.failure.problems,
    };
    assert.deepEqual(yield* previewed(world), refused);
    yield* world.restart;
    assert.deepEqual(yield* previewed(world), refused);
    assert.lengthOf(world.onshape.calls, calls);
    assert.lengthOf(world.onshape.branches(), 0);

    // The user can still ask for another check, and the next edit gets its own picture.
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 2);
    yield* world.discard;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 3);
  }),
);

scenario("Preview: Back to draft after a previous Send added a feature", (world) =>
  Effect.gen(function* () {
    world.change(addLast(variable("new-rib", "rib", "5 mm")));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    world.sync();
    world.change(setValue("Fillet", "radius", "999 mm"));
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
    yield* world.discard;
    const calls = world.onshape.calls.length;
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "failed");
    assert.lengthOf(world.onshape.calls, calls);
    assert.lengthOf(world.onshape.branches(), 0);
  }),
);

scenario("Preview: Back to draft also retires an earlier failed preview", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "999 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "failed");
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
    yield* world.discard;
    assert.lengthOf(world.onshape.branches(), 0);
  }),
);

for (const step of ["save", "write"] as const) {
  scenario(`Preview: Back to draft while a multi-tab preview waits to ${step}`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "999 mm"));
      world.editOther(SIDE, setValue("Boss", "depth", "7 mm"));
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const hold = Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      if (step === "save") world.holdSave(true, hold);
      else world.onshape.interfere({ on: isUpdate, before: hold });
      let deleted: Effect.Effect<void> = Effect.void;
      const preview = yield* Effect.forkScoped(world.preview());
      yield* Effect.gen(function* () {
        yield* Deferred.await(waiting);
        if (step === "write") deleted = yield* deletionOf(world, world.onshape.branches()[0]!.id);
        assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
        yield* world.discard;
      }).pipe(Effect.timeout("4 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(preview).pipe(Effect.timeout("4 seconds"));
      // Only after the click, which goes first.
      yield* deleted.pipe(Effect.timeout("4 seconds"));
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), step === "save" ? 1 : 2);
      assert.lengthOf(world.onshape.branches(), 0);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }),
  );
}

scenario("Preview: Back to draft tells an open panel which feature failed", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "#missing"));
    yield* applyAndSettle(world);
    yield* world.built(true);
    const shown = yield* world.watch().pipe(
      Stream.tap(({ preview }) => (preview ? Effect.void : world.discard)),
      Stream.filter(({ preview }) => preview?._tag === "failed"),
      Stream.runHead,
      Effect.timeout("2 seconds"),
    );
    const refusal = Option.getOrThrow(shown).preview;
    if (refusal?._tag !== "failed") return assert.fail("Missing refusal");
    assert.include(refusal.problems[0], {
      name: "Fillet 1",
      reason: "A parameter does not match its feature spec",
    });
    assert.lengthOf(world.onshape.branches(), 0);
  }),
);

for (const change of ["new main", "restored sibling"] as const) {
  scenario(`Preview: Back to draft checks again after a ${change}`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "#missing"));
      if (change === "restored sibling") world.editOther(SIDE, setValue("Boss", "depth", "7 mm"));
      assert.strictEqual((yield* applyAndSettle(world)).state._tag, "failed");
      yield* world.discard;
      if (change === "new main") world.syncOtherTab();
      else world.restoreOther(setValue("Boss", "depth", "8 mm"));
      yield* world.built();
      yield* previewed(world);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 2);
    }),
  );
}

scenario("Preview: a refused feature comes back by name with the reason from Onshape", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "#missing"));
    yield* world.built();
    const shown = yield* previewed(world);
    if (shown._tag !== "failed") return assert.fail(shown._tag);
    assert.include(shown.problems[0], {
      name: "Fillet 1",
      reason: "A parameter does not match its feature spec",
    });
    assert.isNull(yield* world.read);
  }),
);

scenario(
  "Preview: a late shape cannot replace the latest change, and rapid edits coalesce",
  (world) =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isShapeRead,
        after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const result = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      for (const depth of ["7 mm", "8 mm", "9 mm"]) {
        world.change(setValue("Boss", "depth", depth));
        yield* world.built();
      }
      yield* Deferred.succeed(release, undefined);
      const shown = yield* Fiber.join(result);
      assert.strictEqual(shown._tag, "ready");
      assert.strictEqual(shown.draftRevision, world.draft().revision);
      assert.strictEqual(world.onshape.calls.filter(isUpdate).length, 2);
      assert.strictEqual(world.onshape.branches().length, 1);
      assert.isNull(yield* world.read);
    }),
);

scenario(
  "Preview: after a restart only the unchanged preview goes, even with another branch beside it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const shown = yield* previewed(world);
      assert.strictEqual(shown._tag, "ready");
      const own = onshape.branches()[0]!;
      const other = onshape.addWorkspace(own.name);
      const deleted = yield* Deferred.make<void>();
      onshape.interfere({
        on: isDeleteBranch,
        after: Deferred.succeed(deleted, undefined).pipe(Effect.asVoid),
      });
      yield* world.restart;
      yield* Deferred.await(deleted).pipe(Effect.timeout("3 seconds"));
      assert.isUndefined(onshape.workspace(own.id));
      assert.strictEqual(onshape.branches().length, 1);
      assert.isDefined(onshape.workspace(other.id));
      assert.isNull(yield* world.read);
      // The cleanup was signed in. It must remove the workspace without losing the
      // picture or making another branch when this chat opens again.
      assert.deepEqual(yield* previewed(world), shown);
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
    }),
);

scenario("Preview: somebody else's edit survives the next preview", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    const { id } = onshape.branches()[0]!;
    onshape.edit(id, "changes the fillet", setValue("Fillet", "radius", "2 mm"));
    world.change(setValue("Boss", "depth", "7 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    assert.isDefined(onshape.workspace(id));
    assert.isFalse(onshape.calls.some(isDeleteBranch));
  }),
);

scenario(
  "Preview: a branch refusal leaves the draft editable and a later preview can succeed",
  (world) =>
    Effect.gen(function* () {
      world.onshape.interfere({ on: isCreateBranch, answer: { status: 403, body: {} } });
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      assert.include(yield* previewed(world), { _tag: "unavailable", reason: "permission" });
      assert.isNull(yield* world.read);
      world.change(setValue("Boss", "depth", "7 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
    }),
);

scenario(
  "Preview: after a merge a newer draft still based on the old main never doubles an addition",
  (world) =>
    Effect.gen(function* () {
      world.change(addLast(extrude("added", "New boss", "Sketch", "3 mm")));
      yield* applyAndSettle(world);
      world.change(setValue("Boss", "depth", "9 mm"));
      yield* world.merge;
      yield* world.landed;
      yield* world.refreshed;
      yield* world.built();
      assert.notStrictEqual((yield* previewed(world))._tag, "ready");
      assert.strictEqual(world.onshape.calls.filter(isAdd).length, 1);
    }),
);

scenario(
  "Preview: a previous account's inaccessible branch does not block the new account",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      const first = onshape.branches()[0]!;
      world.switchAccount();
      world.change(setValue("Boss", "depth", "7 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      assert.isDefined(onshape.workspace(first.id));
      assert.strictEqual(onshape.branches().length, 2);
    }),
);

scenario(
  "Preview: restart after a write and a hand-deleted branch leaves the next draft free",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const waiting = yield* Deferred.make<void>();
      onshape.interfere({
        on: isHistoryRead,
        before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      });
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const running = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      yield* Fiber.interrupt(running);
      onshape.removeWorkspace(onshape.branches()[0]!.id);
      yield* world.restart;
      world.change(setValue("Boss", "depth", "7 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      assert.strictEqual(onshape.branches().length, 1);
    }),
);

// Reusing the workspace must not reuse an old answer, leave a reverted change behind,
// write over another person's work, or drop the proof needed by Send and crash cleanup.
scenario(
  "Preview: a pick that was ignored never passes as a second edit of the same size",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(repick);
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      world.change((features) =>
        features.map((one) => (one.featureId === "ById" ? pickedById("JC") : one)),
      );
      onshape.interfere({ on: isUpdate, answer: answersUnchanged(world) });
      yield* world.built();
      assert.notStrictEqual((yield* previewed(world))._tag, "ready");
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
      assert.isFalse(onshape.calls.some(isMerge));
    }),
  [...plate, pickedById("JA")],
);

scenario("Preview: a deleted workspace is replaced on the next size edit", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    onshape.removeWorkspace(onshape.branches()[0]!.id);
    world.change(setValue("Boss", "depth", "7 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
  }),
);

scenario(
  "Preview: signed-out Undo can still use the picture for the same shared size",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      yield* world.built();
      const shown = yield* previewed(world);
      assert.strictEqual(shown._tag, "ready");
      const calls = world.onshape.calls.length;
      world.changeVariable("height", "24 mm");
      assert.strictEqual((yield* world.previewSignedOut())?._tag, "unavailable");
      world.undoVariable();
      world.changeVariable();
      assert.deepEqual(yield* world.previewSignedOut(), {
        ...shown,
        draftRevision: world.draft().revision,
      });
      assert.lengthOf(world.onshape.calls, calls);
    }),
  plate,
  withSizes,
);

// Restoring the same table can have a newer revision. Reuse only for identical
// inputs, keep the clicked revision, and still check for an outside edit before Send.
for (const mode of ["direct", "reopened", "branch changed", "value changed"] as const) {
  scenario(
    `Preview: Send after restoring a shared value, ${mode}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        yield* world.built();
        const first = yield* previewed(world);
        if (first._tag !== "ready") return assert.fail(first._tag);
        world.changeVariable("height", "24 mm");
        world.undoVariable();
        world.changeVariable("width", mode === "value changed" ? "51 mm" : "50 mm");
        const draftRevision = world.draft().revision;
        if (mode === "reopened") {
          yield* world.built();
          assert.deepEqual(yield* previewed(world), { ...first, draftRevision });
        }
        if (mode === "branch changed") onshape.editElsewhere(onshape.branches()[0]!.id);
        const sent = yield* world.sendAll;
        const reused = mode === "direct" || mode === "reopened";
        assert.strictEqual(sent.batchId === first.batchId, reused);
        assert.strictEqual(sent.plan.draftRevision, draftRevision);
        assert.strictEqual((yield* world.rested).state._tag, "merged");
        assert.lengthOf(onshape.calls.filter(isCreateBranch), reused ? 1 : 2);
        assert.lengthOf(onshape.calls.filter(isTableWrite), reused ? 1 : 2);
        // Undo can reuse the same feature states. A different branch needs its own.
        assert.lengthOf(onshape.calls.filter(onBranch(world, isListRead)), reused ? 1 : 2);
        assert.lengthOf(onshape.calls.filter(isMerge), 1);
        assert.strictEqual(
          sizesIn(world)?.[0],
          mode === "value changed" ? "width 51 mm" : "width 50 mm",
        );
      }),
    plate,
    withSizes,
  );
}

scenario(
  "Preview: repeated shared sizes rebuild on one branch and Send uses the last check",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable("height", "24 mm");
      yield* world.built();
      const first = yield* previewed(world);
      if (first._tag !== "ready") return assert.fail(first._tag);
      // The first read after the next write still sees the previous preview.
      const variables = sizes.map((row) => ({
        ...row,
        expression: row.name === "height" ? "24 mm" : row.expression,
        value: "worked out",
      }));
      onshape.interfere({
        on: (call) => isTableRead(call) && onshape.calls.filter(isTableWrite).length === 2,
        answer: { status: 200, body: [{ variableStudioReference: null, variables }] },
      });
      world.sync();
      world.changeVariable();
      yield* world.built();
      const last = yield* previewed(world);
      if (last._tag !== "ready") return assert.fail(last._tag);
      assert.notStrictEqual(last.batchId, first.batchId);
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 2);
      assert.deepEqual(onshape.main().tables[SIZES], sizes);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(world.tryMerge(first.batchId))));
      assert.strictEqual((yield* world.sendAll).batchId, last.batchId);
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* world.refreshed;
      assert.deepEqual(sizesIn(world), newSizes);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 2);
      assert.lengthOf(onshape.branches(), 0);
    }),
  plate,
  withSizes,
);

scenario(
  "Preview: a second size replaces the first on the same branch until the base changes",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      for (const depth of ["6 mm", "7 mm"]) {
        world.change(setValue("Boss", "depth", depth));
        yield* world.built();
        assert.strictEqual((yield* previewed(world))._tag, "ready");
        assert.strictEqual(valueOf(onshape.branches()[0]!.studio.features.at(-1), "depth"), depth);
      }
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(onshape.calls.filter(isUpdate), 2);
      world.syncOtherTab();
      world.change(setValue("Boss", "depth", "8 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
      assert.lengthOf(onshape.calls.filter(isDeleteBranch), 1);
    }),
);

scenario(
  "Preview: Send checks the shared value and reuses the shape without writing it twice",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "ready") return assert.fail(shown._tag);
      const sent = yield* world.sendAll;
      assert.strictEqual(sent.batchId, shown.batchId);
      assert.isNull(sent.checkedBranch);
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(world.placing.checkedPictures, [shown.modelId]);
      yield* world.refreshed;
      assert.deepEqual(sizesIn(world), newSizes);
      assert.strictEqual(world.onshape.calls.filter(isCreateBranch).length, 1);
      assert.strictEqual(world.onshape.calls.filter(isTableWrite).length, 1);
      assert.lengthOf(world.onshape.calls.filter(onBranch(world, isListRead)), 1);
      assert.strictEqual(world.comparing.asked.length, 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      assert.strictEqual(world.onshape.branches().length, 0);
    }),
  plate,
  withSizes,
);

// A missing state on an already broken feature can still yield a usable picture.
scenario(
  "Preview: Send asks again when the old break had no state",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Boss", "depth", "6 mm"));
      onshape.interfere({ on: isUpdate, after: Effect.sync(() => onshape.hideState("Broken")) });
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "ready") return assert.fail(shown._tag);
      const sent = yield* applyAndSettle(world);
      assert.strictEqual(sent.batchId, shown.batchId);
      assert.lengthOf(onshape.calls.filter(onBranch(world, isListRead)), 2);
    }),
  [...plate, fillet("Broken", "Old break", "Gone", "1 mm")],
);

for (const moved of ["main", "branch", "draft"] as const) {
  scenario(`Preview: Send starts over if the ${moved} changed since the check`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "ready") return assert.fail(shown._tag);
      const branch = onshape.branches()[0]!;
      if (moved === "draft") world.change(setValue("Boss", "depth", "7 mm"));
      else
        onshape.edit(
          moved === "branch" ? branch.id : onshape.mainId,
          "the fillet",
          setValue("Fillet", "radius", "2 mm"),
        );
      const sent = yield* applyAndSettle(world);
      assert.notStrictEqual(sent.batchId, shown.batchId);
      assert.notStrictEqual(sent.branchWorkspaceId, branch.id);
      assert.strictEqual(sent.state._tag, "ready-to-merge");
      assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 2);
      assert.strictEqual(world.shapesSaved.length, 2);
      // Main now has a different feature list. Comparing its new shape with the old draft would mislead.
      assert.strictEqual(world.comparing.asked.length, moved === "main" ? 0 : 1);
      if (moved === "branch") assert.isDefined(onshape.workspace(branch.id));
    }),
  );
}

scenario(
  "Preview: a Send that needs a decision stays separate from later previews across a restart",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const shown = yield* previewed(world);
      if (shown._tag !== "ready") return assert.fail(shown._tag);
      const sent = yield* applyAndSettle(world);
      assert.strictEqual(sent.batchId, shown.batchId);
      assert.strictEqual(sent.checkedModelId, shown.modelId);
      yield* world.restart;
      assert.strictEqual((yield* world.read)?.batchId, shown.batchId);
      world.passTime(5 * 60_000);
      world.change(setValue("Boss", "depth", "7 mm"));
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      assert.strictEqual((yield* world.read)?.batchId, shown.batchId);
      assert.isDefined(world.onshape.workspace(sent.branchWorkspaceId!));
      assert.strictEqual(world.onshape.branches().length, 2);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(valueOf(world.onshape.main().studio.features.at(-1), "depth"), "6 mm");
    }),
);

// What the user clicked goes first. Onshape takes one call at a time and can need more than a minute for a
// write, so a check of a later draft must not begin while a card waits for Merge.
for (const [until, restarts] of [
  ["Merge", false],
  ["Discard", false],
  ["five minutes", false],
  ["five minutes", true],
] as const)
  scenario(
    `Preview: a later draft waits with an open card for ${until} (restart: ${restarts})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.keepLaterEdits();
        world.change(setValue("Boss", "depth", "6 mm"));
        yield* world.built(true);
        assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
        if (restarts) {
          yield* world.restart;
          yield* world.read;
        }
        const sent = onshape.calls.length;
        world.change(setValue("Boss", "depth", "7 mm"));
        yield* world.built(true);
        const answers = yield* Queue.unbounded<CadDraftPreview | null>();
        yield* world.placementPreview().pipe(
          Stream.runForEach((answer) => Queue.offer(answers, answer)),
          Effect.forkScoped,
        );
        yield* TestClock.adjust("2 seconds");
        // Above all never "building".
        assert.isNull(yield* Queue.take(answers));
        yield* TestClock.adjust("2 seconds");
        yield* TestClock.adjust("4 minutes");
        assert.strictEqual(yield* Queue.size(answers), 0);
        assert.lengthOf(onshape.calls, sent);
        assert.isNull(yield* world.previewStatus());
        if (until === "Merge") {
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
          const merge = onshape.calls.findIndex(isMerge);
          assert.isFalse(onshape.calls.slice(sent, merge).some(isCreateBranch));
          return;
        }
        if (until === "Discard") yield* world.discard;
        else yield* TestClock.adjust("1 minute");
        assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual((yield* Queue.take(answers))?._tag, "ready");
        assert.lengthOf(onshape.calls.slice(sent).filter(isCreateBranch), 1);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );

// The card closes while the check still reads a file, waits for a lock or asks who is signed in. It has said nothing
// so far, and the panel must not go from nothing to a result that took Onshape a minute.
for (const until of ["Discard", "five minutes"] as const)
  scenario(
    `Preview: a check that was getting ready when the card closed says so (${until})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.keepLaterEdits();
        world.change(setValue("Boss", "depth", "6 mm"));
        yield* world.built(true);
        assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
        const sent = onshape.calls.length;
        world.change(setValue("Boss", "depth", "7 mm"));
        yield* world.built(true);
        const held = yield* world.holdSession;
        const answers = yield* Queue.unbounded<CadDraftPreview | null>();
        yield* world.placementPreview().pipe(
          Stream.runForEach((answer) => Queue.offer(answers, answer)),
          Effect.forkScoped,
        );
        assert.isNull(yield* Queue.take(answers));
        yield* TestClock.adjust("2 seconds");
        yield* held.asked;
        if (until === "Discard") yield* world.discard;
        else yield* TestClock.adjust("5 minutes");
        yield* held.goOn;
        assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual((yield* Queue.take(answers))?._tag, "ready");
        assert.lengthOf(onshape.calls.slice(sent).filter(isCreateBranch), 1);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );

// The write that is running can't be taken back. The next one of the check must not come before the click's.
for (const click of ["Merge", "Send"] as const)
  scenario(`Preview: ${click} stops a check that it can't take over, and it runs later`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const edit = (depth: string, radius: string) => {
        world.change(setValue("Boss", "depth", depth));
        world.change(setValue("Fillet", "radius", radius));
      };
      world.keepLaterEdits();
      edit("6 mm", "2 mm");
      yield* world.built();
      if (click === "Merge") {
        assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
        world.passTime(5 * 60_000);
        edit("7 mm", "1 mm");
        yield* world.built();
      }
      const writing = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      onshape.interfere({
        on: isUpdate,
        before: Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(goOn))),
      });
      const check = yield* Effect.forkScoped(world.previewElsewhere());
      yield* Deferred.await(writing);
      const branch = onshape.branches().at(-1)!.id;
      if (click === "Merge") yield* world.merge;
      else yield* world.apply;
      yield* Deferred.succeed(goOn, undefined);
      if (click === "Merge") {
        assert.strictEqual((yield* world.landed).state._tag, "merged");
        yield* Fiber.join(check);
      } else {
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
        yield* world.discard;
        const later = Option.getOrThrow(yield* Fiber.join(check));
        assert.strictEqual(later?._tag, "ready");
      }
      const written = onshape.calls.filter((call) => isUpdate(call) && call.path.includes(branch));
      assert.lengthOf(written, 1);
    }).pipe(Effect.timeout("10 seconds")),
  );

/** Holds the first call of this kind until `goOn`. */
const hold = Effect.fnUntraced(function* (world: World, on: (call: OnshapeCall) => boolean) {
  const waiting = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  world.onshape.interfere({
    on,
    before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
  });
  return { begun: Deferred.await(waiting), goOn: Deferred.succeed(release, undefined) };
});
/** Whether this branch has been deleted. To be asked before that can happen. */
const deletionOf = Effect.fnUntraced(function* ({ onshape }: World, id: string) {
  const deleted = yield* Deferred.make<void>();
  onshape.interfere({
    on: (call) => isDeleteBranch(call) && call.path.includes(id),
    after: Deferred.succeed(deleted, undefined).pipe(Effect.asVoid),
  });
  return Deferred.await(deleted);
});
/** What came from here on up to the merge, without the document. */
const upToMerge = ({ onshape }: World, since: number) => {
  const after = onshape.calls.slice(since);
  return after
    .slice(0, after.findIndex(isMerge) + 1)
    .map(({ method, path }) => `${method} ${path.replace(/^.*\/w\//, "")}`);
};
const branchesMade = ({ onshape }: World) =>
  onshape.calls.flatMap((call) =>
    isCreateBranch(call) && "body" in call ? [(call.body as { name: string }).name] : [],
  );

// The desktop sends one call at a time. After the write that is running, all calls belong to the click.
scenario(
  "Preview: after a running write only Merge talks to Onshape until it is through",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.keepLaterEdits();
      world.change(setValue("Boss", "depth", "6 mm"));
      yield* world.built();
      const card = yield* applyAndSettle(world);
      assert.strictEqual(card.state._tag, "ready-to-merge");
      world.passTime(5 * 60_000);
      world.change(setValue("Boss", "depth", "7 mm"));
      world.change(setValue("Fillet", "radius", "1 mm"));
      yield* world.built();
      const queue = yield* Semaphore.make(1);
      const queued = yield* Queue.unbounded<void>();
      world.serializeDesktopWrites({
        ...queue,
        withPermit: (call) =>
          Effect.andThen(Queue.offer(queued, undefined), queue.withPermit(call)),
      });
      const write = yield* hold(world, isUpdate);
      const check = yield* Effect.forkScoped(world.previewElsewhere());
      yield* write.begun;
      const { id } = onshape.branches().at(-1)!;
      const deleted = yield* deletionOf(world, id);
      const before = onshape.calls.length;
      yield* Queue.takeAll(queued);
      const merge = yield* Effect.forkScoped(world.merge);
      yield* Queue.take(queued);
      assert.lengthOf(onshape.calls, before, "Merge waits for the write in the desktop's queue");
      yield* write.goOn;
      yield* Fiber.join(merge);
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      // The draft has been read again since, so there is nothing left to check for the old one.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(check)));
      assert.deepEqual(upToMerge(world, before), [
        `GET ${card.branchWorkspaceId}/currentmicroversion`,
        `GET ${onshape.mainId}/currentmicroversion`,
        "POST " + onshape.calls.find(isMerge)!.path.replace(/^.*\/w\//, ""),
      ]);
      // Its branch goes after that, by itself.
      yield* deleted;
      assert.isUndefined(onshape.workspace(id));
    }).pipe(Effect.timeout("10 seconds")),
);

// A size makes Onshape rebuild everything, so the first write of such a check can take longer than a minute.
for (const when of ["while the first is sent", "with the card open"] as const)
  scenario(
    `Preview: a new size ${when} starts no check before the click on Merge`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.keepLaterEdits();
        world.serializeDesktopWrites(yield* Semaphore.make(1));
        world.changeVariable("width", "60 mm");
        yield* world.built(true);
        const creating = yield* hold(world, isCreateBranch);
        yield* world.apply;
        yield* creating.begun;
        const answers = yield* Queue.unbounded<CadDraftPreview | null>();
        const change = Effect.gen(function* () {
          world.undoVariable();
          world.changeVariable("width", "48 mm");
          yield* world.built();
          yield* world.placementPreview().pipe(
            Stream.runForEach((answer) => Queue.offer(answers, answer)),
            Effect.forkScoped,
          );
        });
        if (when === "while the first is sent") {
          yield* change;
          assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
          yield* TestClock.adjust("2 seconds");
        }
        yield* creating.goOn;
        const card = yield* world.settled;
        assert.strictEqual(card.state._tag, "ready-to-merge");
        const sent = onshape.calls.length;
        if (when === "with the card open") yield* change;
        // The check says itself that it waits.
        assert.isNull(yield* Queue.take(answers));
        yield* TestClock.adjust("2 seconds");
        yield* TestClock.adjust("4 minutes");
        assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
        assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
        assert.lengthOf(onshape.calls, sent);
        yield* world.merge;
        assert.strictEqual((yield* world.landed).state._tag, "merged");
        assert.deepEqual(upToMerge(world, sent), [
          `GET ${card.branchWorkspaceId}/currentmicroversion`,
          `GET ${onshape.mainId}/currentmicroversion`,
          "POST " + onshape.calls.find(isMerge)!.path.replace(/^.*\/w\//, ""),
        ]);
      }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
    undefined,
    withSizes,
  );

/** Lets the desktop send one call at a time, and tells of each that asks for its turn. */
const oneAtATime = Effect.fnUntraced(function* (world: World) {
  const queue = yield* Semaphore.make(1);
  const queued = yield* Queue.unbounded<void>();
  world.serializeDesktopWrites({
    ...queue,
    withPermit: (call) => Effect.andThen(Queue.offer(queued, undefined), queue.withPermit(call)),
  });
  return queued;
});

scenario("Preview: Send stops a check already while it saves itself", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    world.change(setValue("Fillet", "radius", "2 mm"));
    yield* world.built();
    const write = yield* hold(world, isUpdate);
    const check = yield* Effect.forkScoped(world.previewElsewhere());
    yield* write.begun;
    const { id } = onshape.branches()[0]!;
    const deleted = yield* deletionOf(world, id);
    const saving = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.holdSave(
      false,
      Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    // A second write would come before the check could end.
    const second = yield* hold(world, (call) => isUpdate(call) && call.path.includes(id));
    const send = yield* Effect.forkScoped(world.apply);
    yield* Deferred.await(saving);
    yield* write.goOn;
    const writes = yield* second.begun.pipe(Effect.timeoutOption("300 millis"));
    onshape.clearInterference();
    const gone = yield* deletionOf(world, id);
    yield* second.goOn;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(send);
    assert.isTrue(Option.isNone(writes), "it writes while the Send is saved");
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    yield* world.discard;
    yield* Effect.race(deleted, gone);
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(check))?._tag, "ready");
  }).pipe(Effect.timeout("10 seconds")),
);

for (const isEdited of [false, true])
  scenario(
    `Preview: a cleanup that began before the click on Merge ends for it (edited by others: ${isEdited})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.keepLaterEdits();
        world.change(setValue("Boss", "depth", "6 mm"));
        yield* world.built();
        const card = yield* applyAndSettle(world);
        world.passTime(5 * 60_000);
        world.change(setValue("Boss", "depth", "7 mm"));
        yield* world.built();
        assert.strictEqual(Option.getOrThrow(yield* world.previewElsewhere())?._tag, "ready");
        const { id } = onshape.branches().at(-1)!;
        world.change(setValue("Fillet", "radius", "1 mm"));
        yield* world.built();
        const queued = yield* oneAtATime(world);
        const read = yield* hold(world, (call) => isVersionRead(call) && call.path.includes(id));
        yield* Effect.forkScoped(world.previewElsewhere());
        yield* read.begun;
        const before = onshape.calls.length;
        yield* Queue.takeAll(queued);
        const looks = yield* hold(
          world,
          (call) => isVersionRead(call) && call.path.includes(card.branchWorkspaceId!),
        );
        const click = yield* Effect.forkScoped(world.merge);
        yield* Queue.take(queued);
        yield* read.goOn;
        yield* looks.begun;
        // After the cleanup has seen who worked there, and before it could delete anything.
        if (isEdited) onshape.editElsewhere(id);
        const deleted = yield* deletionOf(world, id);
        yield* looks.goOn;
        yield* Fiber.join(click);
        assert.strictEqual((yield* world.landed).state._tag, "merged");
        assert.deepEqual(upToMerge(world, before), [
          `GET ${card.branchWorkspaceId}/currentmicroversion`,
          `GET ${onshape.mainId}/currentmicroversion`,
          "POST " + onshape.calls.find(isMerge)!.path.replace(/^.*\/w\//, ""),
        ]);
        if (!isEdited) return yield* deleted;
        yield* world.refreshed;
        yield* world.restart;
        assert.isTrue(Option.isNone(yield* deleted.pipe(Effect.timeoutOption("300 millis"))));
        assert.isDefined(onshape.workspace(id), "their work is lost");
      }).pipe(Effect.timeout("10 seconds")),
  );

for (const end of ["the next read fails", "Weaver restarts"] as const)
  scenario(
    `Preview: the branch with the first of two tables is deleted when ${end}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        world.changeVariable("width", "60 mm", OUTER);
        yield* world.built();
        const write = yield* hold(world, isTableWrite);
        const check = yield* Effect.forkScoped(world.previewElsewhere());
        yield* write.begun;
        const { id } = onshape.branches()[0]!;
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onshape.interfere({
          on: (call) => isTableRead(call) && call.path.includes(id),
          before: Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
          fail: new OnshapeBlockedError({ reason: "limited" }),
        });
        const deleted = yield* deletionOf(world, id);
        yield* write.goOn;
        yield* Deferred.await(reading);
        if (end === "Weaver restarts") yield* world.restart;
        else {
          yield* world.apply;
          yield* Deferred.succeed(release, undefined);
          assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
          yield* world.discard;
          yield* Fiber.join(check);
        }
        yield* deleted;
        assert.lengthOf(
          onshape.calls.filter((call) => isTableWrite(call) && call.path.includes(id)),
          1,
        );
      }).pipe(Effect.timeout("6 seconds")),
    undefined,
    (onshape) => {
      withSizes(onshape);
      onshape.editTable(onshape.mainId, OUTER, () => sizes);
    },
  );

// The desktop has one queue for all documents.
scenario("Preview: Merge also stops the check of another document", (world) =>
  Effect.gen(function* () {
    const { onshape, elsewhere } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
    world.importElsewhere();
    world.change(() => plate);
    yield* world.built();
    const queued = yield* oneAtATime(world);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    elsewhere.interfere({
      on: isAdd,
      before: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    yield* Effect.forkScoped(world.previewElsewhere());
    yield* Deferred.await(started);
    yield* Queue.takeAll(queued);
    const click = yield* Effect.forkScoped(world.merge);
    yield* Queue.take(queued);
    let written = -1;
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() => {
        written = elsewhere.calls.filter(isAdd).length;
      }),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(click);
    yield* world.landed;
    assert.strictEqual(written, 1);
  }).pipe(Effect.timeout("6 seconds")),
);

scenario(
  "Preview: a check does not move the bar when the click came while it saved that",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm")));
      yield* world.built();
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.holdBarSave(
        Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const check = yield* Effect.forkScoped(world.previewElsewhere());
      yield* Deferred.await(saving);
      const { id } = onshape.branches()[0]!;
      yield* world.apply;
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      yield* world.discard;
      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(check))?._tag, "ready");
      assert.isFalse(onshape.calls.some((call) => isBarMove(call) && call.path.includes(id)));
    }).pipe(Effect.timeout("8 seconds")),
);

// Each write is one of its own, so the click may come between any two of them.
for (const [title, prepare, change, first, next] of [
  [
    "two tables",
    (onshape: World["onshape"]) => {
      withSizes(onshape);
      onshape.editTable(onshape.mainId, OUTER, () => sizes);
    },
    (world: World) => {
      world.changeVariable();
      world.changeVariable("width", "60 mm", OUTER);
    },
    isTableWrite,
    isTableWrite,
  ],
  [
    "the rollback bar and a new feature",
    () => undefined,
    (world: World) => world.change(addAfter("Sketch", extrude("mid", "Mid", "Sketch", "1 mm"))),
    isBarMove,
    isAdd,
  ],
] as const)
  scenario(
    `Preview: Send in another chat stops a check between ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        change(world);
        yield* world.built();
        const write = yield* hold(world, first);
        const check = yield* Effect.forkScoped(world.previewElsewhere());
        yield* write.begun;
        const { id } = onshape.branches()[0]!;
        const deleted = yield* deletionOf(world, id);
        yield* world.apply;
        yield* write.goOn;
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
        const written = onshape.calls.filter(
          (call) => call.path.includes(id) && (first(call) || next(call)),
        );
        assert.lengthOf(written, 1);
        // What was written is proven, so the branch can go once the click is through.
        assert.isDefined(onshape.workspace(id));
        yield* world.discard;
        assert.strictEqual(Option.getOrThrow(yield* Fiber.join(check))?._tag, "ready");
        yield* deleted;
      }).pipe(Effect.timeout("10 seconds")),
    undefined,
    prepare,
  );

scenario("Preview: a card ends the wait for a check even while another chat still sends", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    const first = yield* hold(world, isCreateBranch);
    const second = yield* hold(world, isCreateBranch);
    yield* world.apply;
    yield* first.begun;
    yield* world.applyElsewhere;
    yield* second.begun;
    const answers = yield* Queue.unbounded<CadDraftPreview | null>();
    yield* world.previewsElsewhere().pipe(
      Stream.runForEach((answer) => Queue.offer(answers, answer)),
      Effect.forkScoped,
    );
    assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
    yield* TestClock.adjust("2 seconds");
    yield* first.goOn;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.isNull(yield* Queue.take(answers).pipe(Effect.timeout("2 seconds")));
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

scenario("Preview: a saved card that is opened ends the wait behind another chat's Send", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(true);
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
    yield* world.restart;
    const sending = yield* hold(world, isCreateBranch);
    yield* world.applyElsewhere;
    yield* sending.begun;
    const answers = yield* Queue.unbounded<CadDraftPreview | null>();
    yield* world.previewsElsewhere().pipe(
      Stream.runForEach((answer) => Queue.offer(answers, answer)),
      Effect.forkScoped,
    );
    assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual((yield* world.read)?.state._tag, "ready-to-merge");
    assert.isNull(yield* Queue.take(answers).pipe(Effect.timeout("2 seconds")));
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("5 seconds")),
);

scenario("Preview: a check that is stopped twice leaves both of its branches on record", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    world.change(setValue("Fillet", "radius", "2 mm"));
    yield* world.built();
    let write = yield* hold(world, isUpdate);
    const check = yield* Effect.forkScoped(world.previewElsewhere());
    const deleted: Array<Effect.Effect<void>> = [];
    for (let time = 0; time < 2; time += 1) {
      yield* write.begun;
      deleted.push(yield* deletionOf(world, onshape.branches().at(-1)!.id));
      // This Send ends without a card, so the check begins again at once.
      onshape.interfere({ on: isCreateBranch, answer: { status: 403, body: {} } });
      yield* world.apply;
      const last = write;
      if (time === 0) write = yield* hold(world, isUpdate);
      yield* last.goOn;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
    }
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(check))?._tag, "ready");
    const names = branchesMade(world).filter((name) => name.includes("preview"));
    assert.lengthOf(names, 3);
    assert.lengthOf(new Set(names), 3, "no name is used twice");
    yield* Effect.all(deleted);
  }).pipe(Effect.timeout("12 seconds")),
);

scenario("Preview: a Merge that is refused does not hold up the checks", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.keepLaterEdits();
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built(true);
    assert.strictEqual((yield* applyAndSettle(world)).state._tag, "ready-to-merge");
    world.change(setValue("Boss", "depth", "7 mm"));
    yield* world.built(true);
    yield* TestClock.adjust("4 minutes");
    onshape.interfere({
      on: (call) => call.path.endsWith("/currentmicroversion"),
      fail: new OnshapeBlockedError({ reason: "limited" }),
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(world.mergeAtOnce)));
    const answers = yield* Queue.unbounded<CadDraftPreview | null>();
    yield* world.placementPreview().pipe(
      Stream.runForEach((answer) => Queue.offer(answers, answer)),
      Effect.forkScoped,
    );
    assert.isNull(yield* Queue.take(answers));
    yield* TestClock.adjust("2 seconds");
    yield* TestClock.adjust("57 seconds");
    assert.strictEqual(yield* Queue.size(answers), 0);
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* Queue.take(answers))?._tag, "building");
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual((yield* Queue.take(answers))?._tag, "ready");
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
);

scenario("Preview: a check that is done when the click comes is not made again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    const saving = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    // The save after the last answer is the one that ends the check.
    onshape.interfere({
      on: isListRead,
      after: Effect.sync(() =>
        world.holdSave(
          true,
          Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      ),
    });
    const check = yield* Effect.forkScoped(world.previewElsewhere());
    yield* Deferred.await(saving);
    yield* world.apply;
    yield* Deferred.succeed(release, undefined);
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(check))?._tag, "ready");
    assert.lengthOf(
      branchesMade(world).filter((name) => name.includes("preview")),
      1,
    );
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.lengthOf(onshape.calls.filter(isMerge), 0);
  }).pipe(Effect.timeout("10 seconds")),
);

scenario("Preview: the branch changes after Send takes it over but before Merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    const shown = yield* previewed(world);
    if (shown._tag !== "ready") return assert.fail(shown._tag);
    const { id } = onshape.branches()[0]!;
    onshape.interfere({
      on: (call) =>
        call.path.includes(onshape.mainId) && call.path.endsWith("/currentmicroversion"),
      after: Effect.sync(() => onshape.editElsewhere(id)),
    });
    const sent = yield* world.sendAll;
    assert.strictEqual(sent.batchId, shown.batchId);
    assert.deepEqual((yield* world.rested).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "branch-changed" },
    });
    assert.isFalse(onshape.calls.some(isMerge));
    assert.isDefined(onshape.workspace(id));
  }),
);

// A new selected tab during the version reads must not replace the previewed tab.
scenario("Preview: switch tabs during the handoff", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    const shown = yield* previewed(world);
    if (shown._tag !== "ready") return assert.fail(shown._tag);
    world.onshape.interfere({
      on: (call) => call.path.endsWith("/currentmicroversion"),
      after: Effect.sync(() => world.selectClean(SIDE)),
    });
    const sent = yield* world.sendAll;
    assert.strictEqual(sent.batchId, shown.batchId);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    assert.isTrue(
      sameFeatureJson(
        world.onshape.main().studio.features,
        setValue("Boss", "depth", "6 mm")(plate),
      ),
    );
  }),
);

scenario("Preview: a newer draft during the handoff stays above the click", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.keepLaterEdits();
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    onshape.interfere({
      on: (call) => call.path.endsWith("/currentmicroversion"),
      after: Effect.sync(() => world.change(setValue("Boss", "depth", "7 mm"))),
    });
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    yield* world.refreshed;
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
    assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
    assert.isTrue(
      sameFeatureJson(onshape.main().studio.features, setValue("Boss", "depth", "6 mm")(plate)),
    );
    assert.isTrue(
      sameFeatureJson(world.draft().workingFeatures, setValue("Boss", "depth", "7 mm")(plate)),
    );
  }),
);

scenario("Preview: Send publishes immediately while cleanup has the document lock", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.interfere({
      on: isDeleteBranch,
      before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    world.change(setValue("Fillet", "radius", "2 mm"));
    yield* world.built();
    const running = yield* Effect.forkScoped(previewed(world));
    yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
    const sent = yield* world.apply.pipe(Effect.timeout("2 seconds"));
    assert.strictEqual(sent.state._tag, "applying");
    assert.strictEqual((yield* world.read)?.batchId, sent.batchId);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.interrupt(running);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 2);
  }),
);

const newSizes = ["width 50 mm", "height 20 mm", "half #width / 2"];

/**
 * Calls the plain path makes, except its final delete. Asserted below, so a longer path fails the test. The
 * other two are with a value for a Variable Studio as well, and with nothing but that.
 */
const CALLS = 21;
const plans = [
  { what: "", calls: CALLS, prepare: undefined, edits: true, value: false },
  { what: "values and features, ", calls: 29, prepare: withSizes, edits: true, value: true },
  { what: "only a value, ", calls: 23, prepare: withSizes, edits: false, value: true },
] as const;
const cutOffs = [
  ["its answer is lost", "answer", false],
  ["it never arrives", "request", false],
  ["Weaver crashes after it lands", "answer", true],
  ["Weaver crashes before it lands", "request", true],
] as const;

for (const { what, calls, prepare, edits, value } of plans)
  for (const [title, lose, crash] of cutOffs) {
    for (let nth = 1; nth <= calls; nth += 1) {
      scenario(
        `M6 R4 R9 R10 R14 V3 V14 ${what}call ${nth} of ${calls} is cut off: ${title}`,
        (world) =>
          Effect.gen(function* () {
            const { onshape } = world;
            if (edits) world.change(everyKind);
            if (value) world.changeVariable();
            let count = 0;
            const reached = yield* Deferred.make<void>();
            const hang = Deferred.succeed(reached, undefined).pipe(Effect.andThen(never));
            onshape.interfere({
              on: () => ++count === nth,
              ...(crash ? (lose === "answer" ? { after: hang } : { before: hang }) : { lose }),
            });
            yield* world.apply;
            if (crash) {
              const drive = Effect.gen(function* () {
                yield* world.settled;
                // The checks before a merge run inside the click itself.
                yield* world.merge;
                return yield* Effect.never;
              });
              yield* Effect.raceFirst(Deferred.await(reached), drive);
              yield* world.restart;
              const { state } = yield* world.settled;
              if (state._tag === "interrupted") {
                assert.strictEqual(
                  state.during,
                  onshape.calls.some(isMerge) ? "merging" : "applying",
                );
              }
            } else {
              yield* world.settled;
            }
            // A read inside the click may fail the click itself; the batch then stays ready.
            const state = yield* finish(world).pipe(
              Effect.catchTags({ OnshapeUnavailableError: () => finish(world) }),
            );
            yield* world.refreshed;
            assert.isAtLeast(count, nth, "the plain path makes fewer calls now, lower CALLS");
            assert.strictEqual(state._tag, "merged");
            if (edits) assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
            if (value) assert.deepEqual(sizesIn(world), newSizes);
            const landed = onshape.calls.filter(isMerge).length;
            assert.isAtMost(landed, lose === "request" ? 2 : 1, "M6: merged again");
            assert.isAtMost(onshape.branches().length, 1);
            if (onshape.branches().length > 0) {
              yield* world.discard;
              assert.strictEqual(onshape.branches().length, 0, "R10: a branch was forgotten");
              assert.strictEqual((yield* world.read)!.state._tag, "merged");
            }
          }),
        undefined,
        prepare,
      );
    }
  }

for (const { what, calls, prepare, edits, value } of plans)
  scenario(
    `the plain path, ${what}makes the number of calls the scenarios above cut off`,
    (world) =>
      Effect.gen(function* () {
        if (edits) world.change(everyKind);
        if (value) world.changeVariable();
        yield* applyAndMerge(world);
        const deletes = world.onshape.calls.filter(isDeleteBranch).length;
        assert.strictEqual(world.onshape.calls.length - deletes, calls);
      }),
    undefined,
    prepare,
  );

// Cut off between two saves

const conflicting = setValue("Fillet", "radius", "6 mm");
for (const [title, saveCount, prepare] of [
  ["a batch that merges", 20, () => undefined],
  [
    "a batch that conflicts",
    6,
    ({ onshape }: World) => onshape.edit(onshape.mainId, "fillet radius to 6 mm", conflicting),
  ],
] as const) {
  const change = saveCount === 20 ? everyKind : setValue("Fillet", "radius", "4 mm");
  for (let nth = 1; nth <= saveCount; nth += 1) {
    scenario(
      `L11 R14 M6 Weaver dies right after save ${nth} of ${saveCount} of ${title}`,
      (world) =>
        Effect.gen(function* () {
          world.change(change);
          prepare(world);
          const died = yield* world.dieAfterSave(nth);
          const drive = Effect.gen(function* () {
            yield* world.apply;
            yield* world.settled;
            yield* world.merge;
            return yield* Effect.never;
          });
          yield* Effect.raceFirst(died, drive);
          yield* world.restart;
          if (saveCount === 20) {
            yield* finish(world);
            assert.deepEqual(summary(world.onshape.main().studio.features), everyKindInMain);
            return;
          }
          const { state } = yield* world.settled;
          if (state._tag === "interrupted") yield* world.apply;
          assert.strictEqual((yield* world.settled).state._tag, "conflicted");
          assert.isFalse(world.onshape.calls.some((call) => isUpdate(call) || isMerge(call)));
        }),
    );
  }
  scenario(`${title} makes the number of saves the scenarios above cut off`, (world) =>
    Effect.gen(function* () {
      world.change(change);
      prepare(world);
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag === "ready-to-merge") {
        yield* world.merge;
        yield* world.landed;
        yield* world.refreshed;
      }
      assert.strictEqual(world.saves(), saveCount);
    }),
  );
}

// One small record for each answer

/** Weaver dies while it sends the last step of `everyKind`. Returns the records there are by then. */
const dieBeforeTheLast = Effect.fn("dieBeforeTheLast")(function* (world: World) {
  const { onshape } = world;
  world.change(everyKind);
  const reached = yield* Deferred.make<void>();
  onshape.interfere({
    on: isDeleteFeature,
    before: Deferred.succeed(reached, undefined).pipe(Effect.andThen(never)),
  });
  yield* world.apply;
  yield* Deferred.await(reached);
  const lines = NodeFS.readFileSync(world.records, "utf8").split("\n").filter(Boolean);
  assert.isAtLeast(lines.length, 2);
  return lines;
});
const mergesAll = Effect.fn("mergesAll")(function* (world: World) {
  assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  assert.deepEqual(summary(world.onshape.main().studio.features), everyKindInMain);
  assert.isFalse(NodeFS.existsSync(world.records), "the last full save holds them");
});

for (const [title, damage] of [
  ["cut off in the middle", (last: string) => last.slice(0, last.length / 2)],
  ["gone", () => ""],
  ["not JSON", () => "\u0000\u0000"],
] as const) {
  scenario(`SV the record of the last answer is ${title}`, (world) =>
    Effect.gen(function* () {
      const lines = yield* dieBeforeTheLast(world);
      const kept = [...lines.slice(0, -1), damage(lines.at(-1)!)];
      NodeFS.writeFileSync(world.records, `\n${kept.join("\n")}`);
      yield* world.restart;
      assert.deepEqual((yield* world.read)!.state, { _tag: "interrupted", during: "applying" });
      yield* mergesAll(world);
    }),
  );
}

scenario("SV every answer is on record, and only the check is left after a crash", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        setValue("Vheight", "lengthValue", "35 mm"),
        addLast(extrude("new", "New", "Boss", "1 mm")),
      ),
    );
    const reached = yield* Deferred.make<void>();
    const hang = Deferred.succeed(reached, undefined).pipe(Effect.andThen(never));
    onshape.interfere({ on: isListRead, before: hang });
    yield* world.apply;
    yield* Deferred.await(reached);
    // As if the save that says "checking" had come too late.
    const full = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
    const { answers, createdFeatureIds, batch, versionAfter } = full;
    const records = [
      { _tag: "updated", answer: answers.Vheight },
      { _tag: "added", placeholder: "new", answer: answers[createdFeatureIds[0]] },
    ].map((result, index) =>
      JSON.stringify({
        batchId: batch.batchId,
        branchId: batch.branchWorkspaceId,
        index,
        version: versionAfter,
        result,
      }),
    );
    NodeFS.writeFileSync(world.records, `\n${records.join("\n")}`);
    NodeFS.writeFileSync(
      world.file,
      JSON.stringify({
        ...full,
        answers: {},
        createdFeatureIds: [],
        landedSteps: 0,
        batch: { ...batch, featureIds: {}, state: { _tag: "applying", appliedOperations: 0 } },
      }),
    );
    yield* world.restart;
    const writes = onshape.calls.filter((call) => isAdd(call) || isUpdate(call)).length;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(
      onshape.calls.filter((call) => isAdd(call) || isUpdate(call)).length,
      writes,
      "sent a step again",
    );
  }),
);

scenario("GO SV records from before Weaver kept versions count as unanswered", (world) =>
  Effect.gen(function* () {
    const older = (yield* dieBeforeTheLast(world)).map((line) => {
      const { version: _, ...record } = JSON.parse(line);
      return JSON.stringify(record);
    });
    NodeFS.writeFileSync(world.records, `\n${older.join("\n")}`);
    yield* world.restart;
    yield* world.read;
    world.onshape.clearInterference();
    yield* mergesAll(world);
    assert.strictEqual(world.onshape.calls.filter(isCreateBranch).length, 2);
  }),
);

scenario("SV records left behind by an older branch are not taken for new ones", (world) =>
  Effect.gen(function* () {
    const old = yield* dieBeforeTheLast(world);
    yield* world.restart;
    // The panel reads it at once, so the time since contact was lost starts here.
    yield* world.read;
    const { onshape } = world;
    onshape.clearInterference();
    // So that Weaver cannot go on there.
    const [older] = onshape.branches();
    onshape.edit(older!.id, "Fillet to 9 mm", setValue("Fillet", "radius", "9 mm"));
    const reached = yield* Deferred.make<void>();
    onshape.interfere({
      on: isUpdate,
      before: Effect.sync(() => NodeFS.writeFileSync(world.records, `\n${old.join("\n")}`)).pipe(
        Effect.andThen(Deferred.succeed(reached, undefined)),
        Effect.andThen(never),
      ),
    });
    yield* world.apply;
    yield* Deferred.await(reached);
    yield* world.restart;
    yield* world.read;
    onshape.clearInterference();
    yield* mergesAll(world);
  }),
);

scenario("SV the disk is full when an answer has to be recorded", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    let failed: Effect.Effect<void> = Effect.void;
    onshape.interfere({
      on: isUpdate,
      after: Effect.gen(function* () {
        failed = yield* world.failSavesAfter(0);
      }),
    });
    yield* world.apply;
    yield* world.settled;
    yield* failed;
    assert.isFalse(onshape.calls.some(isAdd), "went on without a record");
    yield* world.allowSaves;
    yield* mergesAll(world);
  }),
);

scenario(
  "SV the panel hears every state at once, and progress in between without the details",
  (world) =>
    Effect.gen(function* () {
      const heard = yield* world.told;
      world.change(everyKind);
      yield* applyAndMerge(world);
      const states = heard.map(({ state }) => state._tag);
      const inOrder = states.filter((tag, index) => tag !== states[index - 1]);
      const last = [
        "applying",
        "checking",
        "ready-to-merge",
        "merging",
        "merged-unverified",
        "merged",
      ];
      assert.deepEqual(inOrder.slice(-last.length), last);
      const counts = heard.flatMap(({ state }) =>
        state._tag === "applying" ? [state.appliedOperations] : [],
      );
      assert.deepEqual(
        counts,
        counts.toSorted((a, b) => a - b),
        "progress went back",
      );
      for (const { state, plan } of heard) {
        const isAtWork = state._tag === "applying" || state._tag === "checking";
        const hasDetails = plan.operations.some(
          (one) => one._tag !== "delete-feature" && one.feature.parameters !== undefined,
        );
        assert.strictEqual(hasDetails, !isAtWork, state._tag);
        assert.strictEqual(plan.operations.length, 4);
      }
    }),
);

// What goes on by itself after a merge. The failures (F1 to F18) are in the lane's list.

/** What the panel has heard of a merge that landed: its state, and what Weaver still does about it. */
const afterLanding = (heard: ReadonlyArray<CadBatch>) =>
  heard
    .filter(({ state }) => state._tag.startsWith("merged"))
    .map(({ state, finishing }) => `${state._tag}, ${finishing ?? "through"}`)
    .filter((each, index, all) => each !== all[index - 1]);
/** A client that listens, after each of its news only once it `reads` on. */
const follow = Effect.fnUntraced(function* (
  world: World,
  reads: Effect.Effect<void> = Effect.void,
) {
  const news = yield* Queue.unbounded<CadBatch>();
  yield* world.latest.pipe(
    Stream.runForEach((batch) =>
      batch === null ? Effect.void : Queue.offer(news, batch).pipe(Effect.andThen(reads)),
    ),
    Effect.forkScoped,
  );
  const heard: Array<CadBatch> = [];
  /** The batch once it has landed like this and nothing goes on any more. */
  const through = Effect.fnUntraced(function* (landed: "merged" | "merged-unverified") {
    while (true) {
      const batch = yield* Queue.take(news);
      heard.push(batch);
      if (batch.state._tag === landed && batch.finishing === undefined) return batch;
    }
  });
  return { heard, through };
});

scenario(
  "F1 F2 F13 F14 a good merge is never without a word that it goes on, until all is done",
  (world) =>
    Effect.gen(function* () {
      const { heard, through } = yield* follow(world);
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* applyAndMerge(world);
      const last = yield* through("merged");
      assert.strictEqual(last.branchWorkspaceId, null);
      assert.deepEqual(afterLanding(heard), [
        "merged-unverified, checking",
        "merged, checking",
        "merged, updating",
        "merged, through",
      ]);
    }),
);

scenario("F4 F5 F6 F9 F10 nothing goes on once main cannot be read, nor after a restart", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const before = yield* follow(world);
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.interfere({ on: () => true, fail: new OnshapeSignedOutError() }),
      ),
    });
    yield* world.merge;
    yield* before.through("merged-unverified");
    yield* world.restart;
    const { heard, through } = yield* follow(world);
    yield* through("merged-unverified");
    assert.deepEqual(afterLanding(heard), ["merged-unverified, through"]);
    // "Check what happened" goes on where it was.
    yield* world.merge;
    yield* through("merged");
    assert.deepEqual(afterLanding(heard), [
      "merged-unverified, through",
      "merged-unverified, checking",
      "merged, checking",
      "merged, updating",
      "merged, through",
    ]);
  }),
);

scenario(
  "F19 a client that reads late never hears of a merge that seems to be left alone",
  (world) =>
    Effect.gen(function* () {
      const reads = yield* Deferred.make<void>();
      // Its window sleeps from the first news of the send on.
      const late = yield* follow(world, Deferred.await(reads));
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* applyAndMerge(world);
      const awake = yield* follow(world);
      yield* awake.through("merged");
      yield* Deferred.succeed(reads, undefined);
      assert.strictEqual((yield* late.through("merged")).branchWorkspaceId, null);
      assert.deepEqual(afterLanding(late.heard), ["merged, through"]);
    }),
);

// What became of a merge

scenario("R5 the merge landed but main could not be read afterwards", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const signedOut = yield* Deferred.make<void>();
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.interfere({
          on: () => true,
          before: Effect.asVoid(Deferred.succeed(signedOut, undefined)),
          fail: new OnshapeSignedOutError(),
        }),
      ),
    });
    yield* world.merge;
    yield* Deferred.await(signedOut);
    const unread = yield* world.settled;
    assert.strictEqual(unread.state._tag, "merged-unverified");
    // Whoever opens another part now has to find the messages of this one again.
    assert.deepEqual([...world.merges], [unread.plan.draftRevision]);
    yield* world.merge;
    const { state, checkedAgainst } = yield* world.settled;
    assert.strictEqual(state._tag, "merged");
    if (state._tag === "merged") assert.strictEqual(state.mergedInto, checkedAgainst);
    assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
  }),
);

scenario("R6 Discard after a merge that landed unseen reports the merge", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    const { state } = yield* world.discard;
    assert.strictEqual(state._tag, "merged");
    if (state._tag === "merged") assert.isNull(state.mergedInto);
  }),
);

scenario("R4 M7 finding out that a merge did not land does not send it", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    const { state } = yield* world.merge;
    assert.strictEqual(state._tag, "ready-to-merge");
    assert.strictEqual(world.onshape.calls.filter(isMerge).length, 1);
  }),
);

scenario("R11 someone else's edit is not mistaken for the lost merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "fillet radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
    const { state } = yield* world.merge;
    assert.strictEqual(state._tag, "ready-to-merge");
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "conflicted");
  }),
);

scenario("M6 L10 a merge that lands late is found before anything is applied again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
    const branch = (yield* world.read)!.branchWorkspaceId!;
    onshape.edit(
      onshape.mainId,
      "(the lost merge lands now)",
      () => onshape.workspace(branch)!.studio.features,
    );
    const { state } = yield* world.merge;
    assert.strictEqual(state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
  }),
);

scenario("L10 R4 a merge lands late and its branch is deleted before the next click", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
    const branch = onshape.workspace((yield* world.read)!.branchWorkspaceId!)!;
    onshape.edit(onshape.mainId, "(the lost merge lands now)", () => branch.studio.features);
    onshape.removeWorkspace(branch.id);
    assert.strictEqual((yield* world.merge).state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
  }),
);

scenario("R6 Discard says so when part of a lost merge may be in main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
    assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
  }),
);

scenario("R6 a batch keeps saying that main may hold part of a lost merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    yield* world.apply;
    assert.notProperty(yield* world.settled, "mayBeInMain");
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));

    // The check cannot tell what became of it.
    const checked = yield* world.merge;
    assert.strictEqual(checked.state._tag, "ready-to-merge");
    assert.isTrue(checked.mayBeInMain);
    yield* world.restart;
    assert.isTrue((yield* world.read)!.mayBeInMain);
    // Main has moved, so this goes to a new branch and finds their edit.
    yield* world.merge;
    const again = yield* world.settled;
    assert.strictEqual(again.state._tag, "conflicted");
    assert.isTrue(again.mayBeInMain);
  }),
);

const isMainVersionRead =
  ({ mainId }: World["onshape"]) =>
  (call: OnshapeCall) =>
    call.path.includes(mainId) && call.path.endsWith("/currentmicroversion");

scenario("R6 a lost merge lands while the user confirms the next one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    // Main is unchanged, so there is no doubt yet.
    assert.notProperty(yield* world.merge, "mayBeInMain");
    let reads = 0;
    onshape.interfere({
      on: (call) => isMainVersionRead(onshape)(call) && ++reads === 2,
      before: Effect.sync(() =>
        onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm")),
      ),
    });
    yield* world.merge;
    assert.isTrue((yield* world.settled).mayBeInMain);
    assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
  }),
);

scenario("R6 a batch from before learns of the doubt with the click on Merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 5 mm", setValue("Boss", "depth", "5 mm"));
    yield* world.merge;
    yield* world.merge;
    yield* world.settled;
    // As an older version saved it.
    const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
    delete saved.batch.mayBeInMain;
    NodeFS.writeFileSync(world.file, JSON.stringify(saved));
    yield* world.restart;
    assert.notProperty(yield* world.read, "mayBeInMain");
    const merges = onshape.calls.filter(isMerge).length;
    const told = yield* world.merge;
    assert.strictEqual(told.state._tag, "ready-to-merge");
    assert.isTrue(told.mayBeInMain);
    assert.strictEqual(onshape.calls.filter(isMerge).length, merges, "merged without saying so");
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
  }),
);

for (const [title, interference] of [
  ["refused", { answer: { status: 409, body: { message: "Not now" } } }],
  ["not sent, because the user was signed out", { fail: new OnshapeSignedOutError() }],
] as const) {
  scenario(`R6 a merge that was ${title} leaves no doubt`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, ...interference });
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
      onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
      onshape.interfere({ on: isDeleteBranch, answer: { status: 403, body: { message: "No" } } });
      yield* world.discard;
      const { state, ...batch } = yield* world.settled;
      assert.strictEqual(state._tag, "failed");
      assert.notProperty(batch, "mayBeInMain");
      assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: false });
    }),
  );
}

const alreadyMerged = { answer: { status: 409, body: { message: "Already merged" } } };
const overTheLimit = { fail: new OnshapeBlockedError({ reason: "limited" }) };
const signedOut = { fail: new OnshapeSignedOutError() };
for (const [title, second, canReadMain] of [
  ["is refused", alreadyMerged, true],
  ["is refused, and main cannot be read right then", alreadyMerged, false],
  ["is over the limit", overTheLimit, true],
  ["is over the limit, and main cannot be read right then", overTheLimit, false],
  ["finds the user signed out", signedOut, false],
] as const) {
  scenario(`R4 R6 M6 a merge arrives twice, and the second one ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, twice: true, ...second });
      if (!canReadMain) {
        onshape.interfere({
          on: (call) => isMainVersionRead(onshape)(call) && onshape.calls.some(isMerge),
          fail: new OnshapeUnavailableError({ maybeSent: true }),
        });
      }
      yield* world.merge;
      // Main holds the whole batch, so nothing may say that the merge did not go through.
      assert.deepEqual((yield* world.settled).state, { _tag: "interrupted", during: "merging" });
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
    }),
  );
}

scenario("R4 R6 a merge is refused right after someone else changed main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({
      on: isMerge,
      ...alreadyMerged,
      before: Effect.sync(() =>
        onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm")),
      ),
    });
    yield* world.merge;
    assert.deepEqual((yield* world.settled).state, { _tag: "interrupted", during: "merging" });
    yield* world.merge;
    const checked = yield* world.settled;
    assert.strictEqual(checked.state._tag, "ready-to-merge");
    assert.isTrue(checked.mayBeInMain);
  }),
);

scenario("R6 main has changed since a lost merge, and its list cannot be read", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 5 mm", setValue("Boss", "depth", "5 mm"));
    onshape.interfere({
      on: (call) => call.path.includes(onshape.mainId) && call.path.endsWith("/features"),
      fail: new OnshapeUnavailableError({ maybeSent: true }),
    });
    yield* Effect.exit(world.merge);
    assert.isTrue((yield* world.read)!.mayBeInMain);
  }),
);

scenario("R6 a lost merge stays open when the next one is refused", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 5 mm", setValue("Boss", "depth", "5 mm"));
    yield* world.merge;
    yield* world.merge;
    yield* world.settled;
    onshape.interfere({ on: isMerge, answer: { status: 409, body: { message: "Not now" } } });
    yield* world.merge;
    const refused = yield* world.settled;
    assert.strictEqual(refused.state._tag, "failed");
    assert.isTrue(refused.mayBeInMain);
    assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
  }),
);

for (const [title, act] of [
  ["never arrived, and main is unchanged", () => undefined],
  [
    "landed after all",
    ({ onshape }: World) => {
      const [branch] = onshape.branches();
      onshape.edit(onshape.mainId, "(the lost merge lands now)", () => branch!.studio.features);
    },
  ],
] as const) {
  scenario(`R6 a lost merge that ${title} leaves no doubt`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      act(world);
      yield* world.merge;
      assert.notProperty(yield* world.settled, "mayBeInMain");
    }),
  );
}

for (const [title, theirBoss, recheck] of [
  ["conflicts", "9 mm", "conflicted"],
  ["passes", "5 mm", "ready-to-merge"],
] as const) {
  scenario(`R6 part of a lost merge is still reported after a recheck that ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "answer" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(onshape.mainId, `Boss to ${theirBoss}`, setValue("Boss", "depth", theirBoss));
      yield* world.merge;
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, recheck);
      assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
    }),
  );
}

scenario("L10 R9 someone merges the branch by hand before clicking Merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    const branch = onshape.workspace((yield* world.settled).branchWorkspaceId!)!;
    onshape.edit(onshape.mainId, "merges the branch by hand", () => branch.studio.features);
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
    assert.strictEqual(yield* reasonOf(world.apply), "already-merged");
    assert.strictEqual((yield* world.merge).state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

const mergeByHand = Effect.fn("mergeByHand")(function* ({ onshape, read }: World) {
  const branch = onshape.workspace((yield* read)!.branchWorkspaceId!)!;
  onshape.edit(onshape.mainId, "merges the branch by hand", () => branch.studio.features);
  return branch;
});

scenario("L10 R6 a failed batch is fixed on its branch and merged by hand", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(everyKind, setValue("Fillet", "radius", "999 mm")));
    yield* world.apply;
    const { state, branchWorkspaceId } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    onshape.edit(branchWorkspaceId!, "fixes the fillet", setValue("Fillet", "radius", "3 mm"));
    yield* mergeByHand(world);
    world.change(setValue("Fillet", "radius", "3 mm"));
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
    yield* world.discard;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  }),
);

scenario("L4 a synced draft is not blamed for the failed batch it replaced", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(everyKind, setValue("Fillet", "radius", "999 mm")));
    yield* world.apply;
    onshape.edit(
      (yield* world.settled).branchWorkspaceId!,
      "fixes the fillet",
      setValue("Fillet", "radius", "3 mm"),
    );
    yield* mergeByHand(world);
    world.sync();
    world.change(setValue("Fillet", "radius", "5 mm"));
    assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
    assert.strictEqual((yield* world.discard).state._tag, "merged");
    yield* world.discard;
    assert.strictEqual((yield* world.apply).state._tag, "applying");
  }),
);

scenario(
  "U1 a failed batch on a document that is no longer open does not block a new import",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      onshape.interfere({
        on: isDeleteFeature,
        before: Effect.sync(() =>
          onshape.branches().forEach(({ id }) => onshape.removeWorkspace(id)),
        ),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
      world.importElsewhere();
      world.change(() => plate);
      onshape.interfere({
        on: (call) => call.method === "GET" && call.path.includes(onshape.mainId),
        answer: { status: 403, body: { message: "No access" } },
      });
      assert.strictEqual((yield* world.apply).state._tag, "applying");
    }),
);

scenario("L10 R6 Discard after merging the branch by hand reports the merge", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    yield* mergeByHand(world);
    assert.strictEqual((yield* world.discard).state._tag, "merged");
    yield* world.refreshed;
    // The answer never came, so the branch is kept until the user is sure.
    assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
    yield* world.discard;
    assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");
  }),
);

scenario(
  "U1 Apply finds a lost merge in main, and says so of the part before it refuses",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
      yield* world.apply;
      const { plan } = yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "answer" });
      yield* world.merge;
      yield* world.settled;
      // Neither before the branch goes nor after can main be read.
      for (let read = 0; read < 2; read += 1)
        onshape.interfere({ on: isListRead, answer: { status: 404, body: { message: "No" } } });
      assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
      assert.deepEqual([...world.merges], []);
      assert.strictEqual(yield* reasonOf(world.apply), "already-merged");
      assert.deepEqual([...world.merges], [plan.draftRevision]);
    }),
);

scenario("L10 R8 the branch is merged by hand and then deleted", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    const branch = yield* mergeByHand(world);
    world.onshape.removeWorkspace(branch.id);
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    assert.strictEqual(yield* reasonOf(world.apply), "already-merged");
    assert.strictEqual((yield* world.read)!.state._tag, "merged");
  }),
);

scenario("R1 a half-applied batch is never called ready by a Discard that fails", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isDeleteFeature, lose: "request" });
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isDeleteBranch, lose: "request" });
    yield* Effect.flip(world.discard);
    assert.deepEqual((yield* world.read)!.state, { _tag: "interrupted", during: "applying" });
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
  }),
);

scenario("U1 main's Part Studio is deleted after a lost merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    // Before the branch goes, and after.
    for (let read = 0; read < 2; read += 1) {
      onshape.interfere({
        on: isListRead,
        answer: { status: 404, body: { message: "No such tab" } },
      });
    }
    assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

for (const [title, change] of [
  ["an added feature", addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm"))],
  ["an edit", setValue("Fillet", "radius", "4 mm")],
] as const) {
  scenario(`L10 R6 a lost merge of ${title} lands while Discard deletes the branch`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(change);
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      const request = onshape.calls.find(isMerge)!;
      onshape.interfere({
        on: isDeleteBranch,
        before: Effect.sync(() => onshape.arriveLate(request)),
      });
      assert.strictEqual((yield* world.discard).state._tag, "merged");
      assert.strictEqual(yield* reasonOf(world.apply), "already-merged");
    }),
  );
}

scenario(
  "L10 R6 another tab changed and was synced before the merge, and the merged draft is applied again",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
      yield* world.apply;
      yield* world.settled;
      world.syncOtherTab();
      // Main has moved, so the first click checks it all again.
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      yield* world.landed;
      yield* world.refreshed;
      assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
      const names = onshape.main().studio.features.map(({ name }) => name);
      assert.strictEqual(names.filter((name) => name === "Pocket").length, 1);
    }),
);

const pocket = addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm"));
/** Main moved before the merge, so the pocket was built on two branches, and one of them landed. */
const mergeFromSecondBranch = Effect.fn("mergeFromSecondBranch")(function* (world: World) {
  world.change(pocket);
  yield* world.apply;
  yield* world.settled;
  world.onshape.editElsewhere(world.onshape.mainId);
  yield* world.merge;
  yield* world.settled;
  yield* world.merge;
  yield* world.landed;
  yield* world.refreshed;
});

for (const [title, prepare] of [
  ["was built on two branches", mergeFromSecondBranch],
  [
    "lost a feature in main since",
    Effect.fn(function* (world: World) {
      world.change(all(pocket, addLast(extrude("new-rib", "Rib", "Sketch", "2 mm"))));
      yield* applyAndMerge(world);
      world.onshape.edit(world.onshape.mainId, "deletes the rib", (features) =>
        features.filter(({ name }) => name !== "Rib"),
      );
      world.sync();
    }),
  ],
] as const) {
  scenario(
    `U1 L10 a merged batch ${title}, and newer edits are applied after a save by someone else`,
    (world) =>
      Effect.gen(function* () {
        yield* prepare(world);
        for (const radius of ["4 mm", "5 mm"]) {
          world.change(setValue("Fillet", "radius", radius));
          world.onshape.editElsewhere(world.onshape.mainId);
          assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
        }
      }),
  );
}

// The refresh could use the live draft instead of the click, or forget the new ids
// after recovering a merge whose reply was lost.
for (const lost of [false, true]) {
  scenario(
    `edits after Send: refresh gets the frozen draft and assigned ids, lost=${lost}`,
    (world) =>
      Effect.gen(function* () {
        world.change(pocket);
        const click = world.draft();
        yield* world.apply;
        const checked = yield* world.settled;
        world.change(setValue("Fillet", "radius", "8 mm"));
        if (lost) world.onshape.interfere({ on: isMerge, lose: "answer" });
        yield* world.merge;
        if (lost) {
          yield* world.settled;
          yield* world.restart;
          yield* world.merge;
        }
        yield* world.refreshed;
        assert.strictEqual(world.onshape.calls.filter(isMerge).length, 1);
        assert.deepEqual(world.lastSent()?.workingFeatures, click.workingFeatures);
        assert.deepEqual(world.lastSent()?.plan, checked.plan);
        assert.deepEqual(world.lastSent()?.featureIds, checked.featureIds);
      }),
  );
}

scenario("L10 newer edits stay after a merge, and the robot gets what was merged", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(pocket);
    yield* world.apply;
    yield* world.settled;
    world.change(setValue("Fillet", "radius", "4 mm"));
    const newer = world.draft();
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    yield* turnsForWeaver(world);
    assert.deepEqual(world.draft(), newer);
    assert.notInclude(onshape.events, "Weaver: refreshes the draft from main");
    assert.include(onshape.events, "Weaver: brings the robot up to main");
  }),
);

scenario("U1 L10 another workspace of the document never got what was merged into main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const { id } = onshape.addWorkspace("experiment");
    world.change(pocket);
    yield* applyAndMerge(world);
    world.importWorkspace(id);
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({ on: isCreateBranch, fail: new OnshapeBlockedError({ reason: "limited" }) });
    assert.strictEqual((yield* world.apply).state._tag, "applying");
    yield* world.settled;
  }),
);

scenario("L10 a merge the draft does not know is undone, applied again, and restored", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(pocket);
    yield* world.apply;
    yield* world.settled;
    world.syncOtherTab();
    yield* world.merge;
    yield* world.settled;
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    const landed = onshape.main().studio.features;
    onshape.edit(onshape.mainId, "undoes the merge", (features) =>
      features.filter(({ name }) => name !== "Pocket"),
    );
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    onshape.edit(onshape.mainId, "restores the merged version", () => landed);
    yield* world.merge;
    const [problem] = problemsOf((yield* world.settled).state);
    assert.include(problem, {
      name: "Pocket",
      reason: "An earlier send already put this into the main workspace.",
    });
    yield* world.discard;
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  }),
);

const rib = addLast(extrude("new-rib", "Rib", "Sketch", "2 mm"));
const namesInMain = ({ onshape }: World) => onshape.main().studio.features.map(({ name }) => name);
/** After a merge, someone deletes what it added, and the user syncs. Returns main with only the pocket back. */
const deleteAddedInMain = ({ onshape, sync }: World) => {
  const merged = onshape.main().studio.features;
  onshape.edit(onshape.mainId, "deletes what was added", (features) =>
    features.filter(({ name }) => name !== "Pocket" && name !== "Rib"),
  );
  sync();
  return merged.filter(({ name }) => name !== "Rib");
};

scenario("L10 a synced merge is undone, sent again after another batch, and restored", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(pocket);
    yield* applyAndMerge(world);
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* applyAndMerge(world);
    const merged = deleteAddedInMain(world);
    world.change(pocket);
    onshape.edit(onshape.mainId, "restores the merged version", () => merged);
    // Accepting the restored id into the base would defeat the duplicate guard on the next send.
    const before = world.draft();
    assert.strictEqual(yield* reasonOf(world.syncKeeping), "draft-has-edits");
    assert.strictEqual(world.draft(), before);
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  }),
);

for (const [title, sent, change] of [
  ["only edits", pocket, setValue("Fillet", "radius", "4 mm")],
  ["another new feature", pocket, rib],
  ["another feature that was merged and deleted as well", all(pocket, rib), rib],
] as const) {
  for (const when of ["before Apply", "before Merge"] as const) {
    scenario(
      `U1 L10 someone undoes the deletion of a merged feature ${when}, of ${title}`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          world.change(sent);
          yield* applyAndMerge(world);
          const merged = deleteAddedInMain(world);
          const undo = () => onshape.edit(onshape.mainId, "undoes the deletion", () => merged);
          world.change(change);
          if (when === "before Apply") undo();
          yield* world.apply;
          assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
          if (when === "before Merge") {
            undo();
            yield* world.merge;
            assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
          }
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
          const names = namesInMain(world);
          assert.strictEqual(names.filter((name) => name === "Pocket").length, 1);
          assert.strictEqual(names.includes("Rib"), change === rib);
        }),
    );
  }
}

for (const crashes of [false, true]) {
  const andThen = crashes ? ", and Weaver is restarted" : "";
  scenario(`L10 R6 a lost merge lands while its branch is being replaced${andThen}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(pocket);
      yield* world.apply;
      yield* world.settled;
      const reached = yield* Deferred.make<void>();
      const hang = Deferred.succeed(reached, undefined).pipe(Effect.andThen(never));
      onshape.interfere({ on: isMerge, ...(crashes ? { before: hang } : { lose: "request" }) });
      yield* Effect.gen(function* () {
        yield* world.merge;
        if (crashes) {
          yield* Deferred.await(reached);
          yield* world.restart;
        }
        assert.strictEqual((yield* world.settled).state._tag, "interrupted");
        const request = onshape.calls.findLast(isMerge)!;
        yield* world.merge;
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
        onshape.editElsewhere(onshape.mainId);
        assert.isTrue((yield* world.mergeAtOnce).mayBeInMain);
        const calls = yield* world.mergeAtOnce.pipe(Effect.map(() => onshape.calls.length));
        let seconds = 0;
        for (; onshape.calls.length === calls && seconds < 40; seconds += 1) {
          if (seconds === 29) onshape.arriveLate(request);
          yield* TestClock.adjust("1 second");
          // As slow as a save of Weaver's, so that it has its turn in every second.
          yield* Effect.promise(() =>
            NodeFS.promises.writeFile(`${world.file}.turn`, "", { flush: true }),
          );
        }
        assert.isAtLeast(seconds, 30, "went on before a late merge can have arrived");
      }).pipe(Effect.provide(TestClock.layer()));
      assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(namesInMain(world).filter((name) => name === "Pocket").length, 1);
    }),
  );
}

for (const [title, meanwhile] of [
  ["lands", "lands"],
  ["never arrives", "nothing"],
  ["is still on its way when someone edits the branch", "edited"],
] as const) {
  scenario(`L10 R6 merging again waits for a lost merge that ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const { branchWorkspaceId } = yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* Effect.gen(function* () {
        yield* world.merge;
        assert.strictEqual((yield* world.settled).state._tag, "interrupted");
        const request = onshape.calls.findLast(isMerge)!;
        yield* world.merge;
        assert.strictEqual((yield* world.mergeAtOnce).state._tag, "merging");
        const calls = onshape.calls.length;
        let seconds = 0;
        for (; onshape.calls.length === calls && seconds < 40; seconds += 1) {
          if (seconds === 28 && meanwhile === "edited")
            onshape.edit(branchWorkspaceId!, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
          if (seconds === 29 && meanwhile === "lands") onshape.arriveLate(request);
          yield* TestClock.adjust("1 second");
          // As slow as a save of Weaver's, so that it has its turn in every second.
          yield* Effect.promise(() =>
            NodeFS.promises.writeFile(`${world.file}.turn`, "", { flush: true }),
          );
        }
        assert.isAtLeast(seconds, 30, "merged again while the first one can still arrive");
      }).pipe(Effect.provide(TestClock.layer()));
      const merges = onshape.calls.filter(isMerge).length;
      if (meanwhile === "edited") {
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "branch-changed" },
        });
        return assert.strictEqual(merges, 1);
      }
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(merges, meanwhile === "lands" ? 1 : 2);
      const main = onshape.main().studio.features;
      assert.strictEqual(
        valueOf(
          main.find(({ name }) => name === "Boss"),
          "depth",
        ),
        "5 mm",
      );
    }),
  );
}

scenario("L10 R6 the time for a lost merge runs out while merging again looks at main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const { branchWorkspaceId } = yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    const request = onshape.calls.findLast(isMerge)!;
    yield* world.merge;
    // The last look at main before the merge. The first is for the lost one, the second for the branch.
    let looks = 0;
    onshape.interfere({
      on: (call) => isVersionRead(call) && ++looks === 3,
      after: Effect.sync(() => {
        onshape.arriveLate(request);
        onshape.edit(branchWorkspaceId!, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
        world.passTime(31_000);
      }),
    });
    yield* world.mergeAtOnce;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
    const main = onshape.main().studio.features;
    assert.strictEqual(
      valueOf(
        main.find(({ name }) => name === "Boss"),
        "depth",
      ),
      "5 mm",
    );
  }),
);

for (const [title, on, arrives] of [
  ["landed, and main's version", isVersionRead, true],
  ["landed, and main's list", isListRead, true],
  ["never arrived, and main's version", isVersionRead, false],
] as const) {
  scenario(`L10 R6 a lost merge ${title} cannot be read before merging again`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      const request = onshape.calls.findLast(isMerge)!;
      yield* world.merge;
      let looks = 0;
      onshape.interfere({
        on: (call) => isVersionRead(call) && ++looks === 3,
        after: Effect.sync(() => {
          if (arrives) onshape.arriveLate(request);
          onshape.interfere({ on, fail: new OnshapeUnavailableError({ maybeSent: false }) });
          world.passTime(31_000);
        }),
      });
      yield* world.mergeAtOnce;
      const { state } = yield* world.settled;
      assert.deepEqual(state, { _tag: "interrupted", during: "merging" });
      yield* world.merge;
      // Without another wait, which would take longer than a scenario may.
      if (!arrives) yield* world.mergeAtOnce;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.strictEqual(onshape.calls.filter(isMerge).length, arrives ? 1 : 2);
    }),
  );
}

scenario(
  "R6 U1 nobody answers whether a lost merge landed while Discard deleted its branch",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(pocket);
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      onshape.interfere({
        on: isDeleteBranch,
        after: Effect.sync(() =>
          onshape.interfere({
            on: ({ path }) => path.endsWith("/currentmicroversion"),
            fail: new OnshapeBlockedError({ reason: "limited" }),
          }),
        ),
      });
      assert.deepEqual((yield* world.discard).state, { _tag: "discarded", mayBeInMain: true });
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
);

scenario("U1 R10 a landed merge is found while a replacement branch is unconfirmed", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    const branch = onshape.workspace((yield* world.settled).branchWorkspaceId!)!;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    yield* world.merge;
    onshape.edit(onshape.mainId, "fillet radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
    assert.isTrue((yield* world.merge).mayBeInMain, "said before anything else happens");
    onshape.interfere({ on: isCreateBranch, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(onshape.mainId, "(the lost merge lands now)", () => branch.studio.features);
    assert.strictEqual((yield* world.discard).state._tag, "merged");
    // Main has moved, so nobody can tell whether the unconfirmed branch is as it was made.
    assert.strictEqual(yield* reasonOf(world.discard), "batch-changed");
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
    world.sync();
    world.change(setValue("Fillet", "radius", "5 mm"));
    assert.strictEqual((yield* world.apply).state._tag, "applying");
  }),
);

scenario("R10 a missing Part Studio is not taken for a missing branch", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isListRead,
      answer: { status: 404, body: { message: "No such tab" } },
    });
    yield* world.apply;
    const { state, branchWorkspaceId } = yield* world.settled;
    assert.deepEqual(state, {
      _tag: "failed",
      failure: {
        _tag: "rejected",
        step: "check",
        operationIndex: null,
        status: 404,
        message: "No such tab",
      },
    });
    assert.isNotNull(branchWorkspaceId);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("R4 R5 the disk fills up right after a merge landed", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    // Saves `merging` and `merged-unverified`, then no more.
    const failed = yield* world.failSavesAfter(2);
    yield* world.merge;
    yield* failed;
    yield* world.allowSaves;
    assert.strictEqual((yield* world.merge).state._tag, "merged");
    assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
  }),
);

scenario("R4 a refused merge is a failure, and Apply can pick the batch up again", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isMerge, fail: new OnshapeSignedOutError() });
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(world.onshape.calls.filter(isUpdate).length, 1);
  }),
);

scenario("R1 someone edits an untouched feature on the branch before the check", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isUpdate,
      after: Effect.sync(() =>
        onshape
          .branches()
          .forEach(({ id }) => onshape.edit(id, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"))),
      ),
    });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: {
        _tag: "stopped",
        reason: "branch-changed",
        mismatch: {
          featureId: OnshapeFeatureId.make("Boss"),
          name: "Boss",
          field: "parameters.depth",
        },
      },
    });
  }),
);

scenario(
  "U1 an untouched sketch whose ids change after an earlier step does not fail the batch",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Vheight", "lengthValue", "35 mm"));
      onshape.interfere({
        on: isUpdate,
        after: Effect.sync(() => onshape.renumberIds("On a face")),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    }),
  [
    ...plate,
    feature("Drawn", "newSketch", "On a face", [
      { parameterId: "projected", queries: [{ queryString: "", deterministicIds: ["JDC"] }] },
    ]),
  ],
);

scenario("M5 a workspace that took the deleted branch's name is left alone", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const branch = onshape.workspace((yield* world.settled).branchWorkspaceId!)!;
    onshape.removeWorkspace(branch.id);
    yield* world.merge;
    const theirs = onshape.addWorkspace(branch.name);
    yield* world.discard;
    assert.deepEqual(onshape.branches(), [theirs]);
  }),
);

scenario("M12 a branch someone worked on after the merge is kept until Discard", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape
          .branches()
          .forEach(({ id }) =>
            onshape.edit(id, "keeps working", setValue("Boss", "depth", "9 mm")),
          ),
      ),
    });
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(onshape.branches().length, 1);
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("M4 M3 someone edits the branch between the last check and the merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() =>
        onshape
          .branches()
          .forEach(({ id }) => onshape.edit(id, "8 mm", setValue("Fillet", "radius", "8 mm"))),
      ),
    });
    const draft = world.draft();
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    const { state } = yield* world.landed;
    assert.isTrue(state._tag === "merged" && state.unchecked);
    assert.strictEqual(yield* reasonOf(world.apply), "already-merged");
    assert.deepEqual(
      world.draft(),
      draft,
      "L4: main does not hold the draft, so the draft must stay",
    );
    assert.strictEqual(onshape.branches().length, 1);
  }),
);

scenario("M10 the bar is moved up on the branch after its check", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    onshape.setRollback((yield* world.settled).branchWorkspaceId!, 2);
    yield* world.merge;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "branch-changed" },
    });
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

scenario("M10 R2 the bar never returns to the end while adding", (world) =>
  Effect.gen(function* () {
    world.change(addAfter("Sketch", extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
    let moves = 0;
    world.onshape.interfere({
      on: (call) => call.path.endsWith("/rollback") && ++moves === 2,
      answer: { status: 200, body: {} },
    });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "unexpected-result" },
    });
  }),
);

scenario(
  "M10 R2 main's bar is off the end after the merge, so nothing is called verified",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({
        on: isMerge,
        after: Effect.sync(() => onshape.setRollback(onshape.mainId, 2)),
      });
      yield* world.merge;
      yield* world.settled;
      // Waits for the check that is running, then checks once more.
      assert.strictEqual((yield* world.merge).state._tag, "merged-unverified");
      // U1: Discard must work even though main cannot be verified.
      yield* world.discard;
      assert.strictEqual(onshape.branches().length, 0);
      onshape.setRollback(onshape.mainId, plate.length);
      assert.strictEqual((yield* world.merge).state._tag, "merged");
    }),
);

scenario("R11 half of the result in main is not taken for the lost merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(all(setValue("Fillet", "radius", "4 mm"), setValue("Boss", "depth", "7 mm")));
    onshape.edit(onshape.mainId, "the same fillet radius", setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    onshape.edit(
      onshape.mainId,
      "fillet back to 3 mm, Boss to 7 mm",
      all(setValue("Fillet", "radius", "3 mm"), setValue("Boss", "depth", "7 mm")),
    );
    const draft = world.draft();
    assert.strictEqual((yield* world.merge).state._tag, "ready-to-merge");
    assert.deepEqual(world.draft(), draft);
  }),
);

scenario("M11 Onshape answers a branch creation with main itself", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({ on: isCreateBranch, answer: { status: 200, body: onshape.main() } });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    assert.isFalse(onshape.calls.some(isUpdate));
  }),
);

scenario("R2 a feature that never had a state still blocks", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.hideState("Boss");
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
  }),
);

scenario("R3 main saved again right after the merge is not reported as the merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.edit(onshape.mainId, "deletes the sketch", remove("Sketch")),
      ),
    });
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    const { state } = yield* world.landed;
    assert.isTrue(state._tag === "merged-broken" && state.unchecked);
    if (state._tag !== "merged-broken") return;
    assert.strictEqual(state.microversionId, onshape.main().microversion);
  }),
);

scenario("M9 a block while asking for reasons stops the refresh too", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(fillet("new-fillet", "Boss fillet", "Boss", "1 mm")));
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() => onshape.edit(onshape.mainId, "deletes Boss", remove("Boss"))),
    });
    onshape.interfere({ on: isAskWhy, fail: new OnshapeBlockedError({ reason: "blocked" }) });
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged-broken");
    assert.isTrue(isAskWhy(onshape.calls.at(-1)!), "called again after being blocked");
  }),
);

// Other people and the branch

scenario("M4 someone edits the branch after its check", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const { branchWorkspaceId } = yield* world.settled;
    onshape.edit(
      branchWorkspaceId!,
      "edits the temporary branch",
      setValue("Boss", "depth", "9 mm"),
    );
    const { state } = yield* world.merge;
    assert.deepEqual(state, {
      _tag: "failed",
      failure: { _tag: "stopped", reason: "branch-changed" },
    });
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

for (const [what, isStep] of [
  ["edit", isUpdate],
  ["new feature", isAdd],
  ["delete", isDeleteFeature],
] as const) {
  for (const lose of ["request", "answer"] as const) {
    scenario(
      `R9 R10 L1 the ${lose} of one ${what} is lost, and someone works on that branch`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          world.change(everyKind);
          onshape.interfere({ on: isStep, lose });
          yield* world.apply;
          const cutOff = yield* world.settled;
          assert.deepEqual(cutOff.state, { _tag: "interrupted", during: "applying" });
          const first = cutOff.branchWorkspaceId!;
          onshape.edit(first, "Boss to 9 mm", (features) => [
            ...features.filter(({ featureId }) => featureId !== "Boss"),
            extrude("Boss", "Boss", "Sketch", "9 mm"),
          ]);
          const theirs = onshape.workspace(first)!.microversion;

          yield* world.apply;
          const again = yield* world.settled;
          assert.strictEqual(again.state._tag, "ready-to-merge");
          assert.deepEqual(again.replacedBranchIds, [first], "the user is told of the old branch");
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
          yield* world.refreshed;
          assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
          assert.strictEqual(onshape.workspace(first)?.microversion, theirs, "it was touched");
          yield* world.discard;
          assert.strictEqual(onshape.branches().length, 0);
        }),
    );
  }
}

for (const [title, fail] of [
  ["refused before it was sent", new OnshapeBlockedError({ reason: "limited" })],
  [
    "answered by another API version",
    new OnshapeVersionMismatchError({ expected: "v17", actual: "v18" }),
  ],
] as const) {
  scenario(`R9 U1 the second step is ${title}, and the user tries again`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      onshape.interfere({ on: isAdd, fail });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
      assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
    }),
  );
}

for (const act of ["merge", "discard"] as const)
  scenario(`V4 changes sent before the app was updated can still be ${act}d`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      yield* world.updateApp;
      yield* act === "merge" ? world.merge : world.discard;
      if (act === "merge") assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* act === "merge" ? world.refreshed : Effect.void;
      assert.deepEqual(world.onshape.branches(), []);
    }),
  );

scenario(
  "V1 V5 after an update Apply reads main again by itself, and sends the same edits",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.updateApp;
      yield* world.apply;
      const { plan } = (yield* world.settled)!;
      assert.strictEqual(plan.draftRevision, world.draft().revision);
      assert.deepEqual(
        plan.operations.map(({ _tag }) => _tag),
        ["update-feature"],
      );
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
);

scenario(
  "V2 V3 V5 after an update and a change in Onshape, Apply sends nothing and drops nothing",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      onshape.edit(onshape.mainId, "adds a feature", addLast(theirs));
      yield* world.updateApp;
      const before = world.draft();
      assert.strictEqual(yield* reasonOf(world.apply), "draft-of-other-app");
      assert.deepEqual(world.draft(), before);
      assert.isFalse(onshape.calls.some((call) => isUpdate(call) || isCreateBranch(call)));
    }),
);

for (const [title, interference] of [
  ["the new branch's answer was lost", { on: isCreateBranch, lose: "answer" }],
  ["a change's answer was lost", { on: isUpdate, lose: "answer" }],
  [
    "Onshape answered in a newer version",
    { on: isUpdate, fail: new OnshapeVersionMismatchError({ expected: "v16", actual: "v17" }) },
  ],
] as const)
  scenario(`V7 ${title}, and the app was updated`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      onshape.interfere(interference);
      yield* world.apply;
      yield* world.settled;
      yield* world.updateApp;
      const { state } = (yield* world.read)!;
      assert.deepEqual(state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "other-app" },
      });
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(onshape.branches(), []);
    }),
  );

scenario("V8 a file edit that cannot be read arrives while Apply reads main again", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.updateApp;
    world.beforeSync(world.breakWorkingFile);
    assert.strictEqual(yield* reasonOf(world.apply), "invalid-edit");
    assert.isFalse(world.onshape.calls.some((call) => isUpdate(call) || isCreateBranch(call)));
  }),
);

scenario(
  "V3 a merge after an update and a change in Onshape does not send the older plan again",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      yield* world.updateApp;
      onshape.edit(onshape.mainId, "saves another tab", (features) => features);
      const writes = () =>
        onshape.calls.filter((call) => isUpdate(call) || isCreateBranch(call)).length;
      const sent = writes();
      assert.strictEqual(yield* reasonOf(world.merge), "batch-of-other-app");
      assert.strictEqual(writes(), sent);
      assert.strictEqual((yield* world.read)!.state._tag, "ready-to-merge");
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
);

for (const when of ["during Apply", "before Merge"] as const) {
  scenario(`R8 someone deletes the branch ${when}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      const removeBranch = Effect.sync(() =>
        onshape.branches().forEach(({ id }) => onshape.removeWorkspace(id)),
      );
      if (when === "during Apply") onshape.interfere({ on: isUpdate, before: removeBranch });
      yield* world.apply;
      yield* world.settled;
      if (when === "before Merge") {
        yield* removeBranch;
        yield* world.merge;
      }
      const batch = yield* world.settled;
      assert.deepEqual(batch.state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "branch-missing" },
      });
      assert.isNull(batch.branchWorkspaceId);
      // Nothing is left to discard, so the same draft can be applied again at once.
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
  );
}

scenario("M5 Discard deletes this batch's branch and nothing else", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const theirs = onshape.addWorkspace("weaver-somebody-else-1");
    const before = onshape.main();
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    yield* world.discard;
    assert.deepEqual(onshape.branches(), [theirs]);
    assert.deepEqual(onshape.main(), before);
    assert.strictEqual(yield* reasonOf(world.discard), "batch-not-ready");
  }),
);

scenario("R10 Discard finds a branch whose creation was never confirmed", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({ on: isCreateBranch, lose: "answer" });
    yield* world.apply;
    assert.isNull((yield* world.settled).branchWorkspaceId);
    assert.strictEqual(world.onshape.branches().length, 1);
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
    assert.strictEqual(world.onshape.branches().length, 0);
  }),
);

for (const [title, interference] of [
  ["never arrives", { lose: "request" }],
  ["is refused because the user signed out", { fail: new OnshapeSignedOutError() }],
] as const) {
  scenario(`U1 Discard after a branch creation that ${title} frees the thread`, (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "4 mm"));
      world.onshape.interfere({ on: isCreateBranch, ...interference });
      yield* world.apply;
      yield* world.settled;
      world.change(setValue("Fillet", "radius", "5 mm"));
      if ("lose" in interference) {
        assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
        assert.strictEqual((yield* world.discard).state._tag, "discarded");
      }
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
  );
}

const rejectedStep = (state: CadBatchState) =>
  state._tag === "failed" && state.failure._tag === "rejected" ? state.failure.step : null;

scenario("R10 a refused workspace list does not make the batch forget its branch", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({ on: isCreateBranch, lose: "answer" });
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({
      on: (call) => call.method === "GET" && call.path.endsWith("/workspaces"),
      answer: { status: 403, body: { message: "No access" } },
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    // Not as if the branch itself had been refused, which is what the card takes for missing rights.
    assert.strictEqual(rejectedStep(state), "check");
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
    onshape.interfere({
      on: isCreateBranch,
      answer: { status: 403, body: { message: "No access" } },
    });
    yield* world.apply;
    assert.strictEqual(rejectedStep((yield* world.settled).state), "create-branch");
  }),
);

scenario("R4 a Discard that is cut off can be repeated", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isDeleteBranch, lose: "answer" });
    yield* Effect.flip(world.discard);
    assert.strictEqual((yield* world.read)!.state._tag, "ready-to-merge");
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
  }),
);

// The draft

scenario(
  "L4 L10 edits made while the batch ran survive its merge and are not applied twice",
  (world) =>
    Effect.gen(function* () {
      world.change(everyKind);
      yield* world.apply;
      yield* world.settled;
      world.change(setValue("Fillet", "radius", "9 mm"));
      const newer = world.draft();
      yield* world.merge;
      yield* world.settled;
      yield* world.refreshed;
      assert.deepEqual(world.draft(), newer);
      assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
    }),
);

scenario("L4 a part started while a merge runs stays, and the merged branch goes", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, after: Effect.sync(() => world.startPart(plate)) });
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    assert.deepEqual(onshape.branches(), []);
    assert.isNull(world.draft().manifest);
    assert.deepEqual(world.draft().workingFeatures, plate);
    assert.strictEqual((yield* world.read)!.state._tag, "merged");
  }),
);

scenario("L4 main is restored right after its check, and the draft and its branch stay", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const before = onshape.main().studio.features;
    world.change(everyKind);
    const draft = world.draft();
    world.beforeSync(() =>
      onshape.edit(onshape.mainId, "restores the version before the merge", () => before),
    );
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.draft(), draft);
    assert.strictEqual(onshape.branches().length, 1, "the only copy of the changes in Onshape");
    world.onRestart(Stream.make(owner));
    yield* world.restart;
    yield* turnsForWeaver(world);
    assert.lengthOf(onshape.branches(), 1);
    assert.isFalse(onshape.calls.some(isDeleteBranch));
    yield* world.discard;
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

scenario("L9 R12 drafts that cannot be applied are refused before Onshape hears of them", (world) =>
  Effect.gen(function* () {
    assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");
    world.change((features) => [features[1]!, features[0]!, ...features.slice(2)]);
    assert.strictEqual(yield* reasonOf(world.apply), "reordered");
    assert.strictEqual(yield* reasonOf(world.applyRevision(1)), "draft-changed");
    assert.strictEqual(world.onshape.calls.length, 0);
    assert.isNull(yield* world.read);
  }),
);

// Requests that arrive twice

scenario("R10 a branch that is made twice leaves none behind after a merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isCreateBranch, twice: true });
    yield* world.apply;
    const { branchWorkspaceId, replacedBranchIds } = yield* world.settled;
    assert.strictEqual(onshape.branches().length, 2);
    assert.sameMembers(
      [branchWorkspaceId, ...replacedBranchIds],
      onshape.branches().map(({ id }) => id),
    );
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
    assert.strictEqual(onshape.branches().length, 0);
  }),
);

for (const cutOff of ["request", "answer"] as const) {
  scenario(`R10 M5 made twice, the lookup's ${cutOff} is lost, and a namesake appears`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(everyKind);
      onshape.interfere({ on: isCreateBranch, twice: true });
      onshape.interfere({
        on: (call) => call.method === "GET" && call.path.endsWith("/workspaces"),
        lose: cutOff,
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      yield* world.apply;
      const { branchWorkspaceId } = yield* world.settled;
      const theirs = onshape.addWorkspace(onshape.workspace(branchWorkspaceId!)!.name);
      yield* world.discard;
      assert.deepEqual(onshape.branches(), [theirs]);
    }),
  );
}

/** Main moves twice, branch 3 is never made, and a cut-off Discard leaves only branch 2 behind. */
const leaveOldBranch = Effect.fn("leaveOldBranch")(function* (world: World) {
  const { onshape } = world;
  world.change(everyKind);
  yield* world.apply;
  yield* world.settled;
  onshape.edit(onshape.mainId, "Fillet to 6 mm", setValue("Fillet", "radius", "6 mm"));
  yield* world.merge;
  const second = (yield* world.settled).branchWorkspaceId!;
  onshape.edit(onshape.mainId, "Fillet to 7 mm", setValue("Fillet", "radius", "7 mm"));
  onshape.interfere({ on: isCreateBranch, lose: "request" });
  yield* world.merge;
  yield* world.settled;
  let deletes = 0;
  onshape.interfere({ on: (call) => isDeleteBranch(call) && ++deletes === 2, lose: "request" });
  yield* Effect.flip(world.discard);
  assert.deepEqual(
    onshape.branches().map(({ id }) => id),
    [second],
  );
  return second;
});

scenario("M12 M5 an older branch with the same name is not taken for a new one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const second = yield* leaveOldBranch(world);
    onshape.edit(second, "keeps working", setValue("Fillet", "radius", "8 mm"));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(
      onshape.branches().map(({ id }) => id),
      [second],
      "the edited branch was deleted without a click",
    );
  }),
);

scenario("R4 an older branch is not taken for main, so no merge is made up", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* leaveOldBranch(world);
    onshape.interfere({ on: isCreateBranch, lose: "request" });
    yield* world.apply;
    yield* world.settled;
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

scenario("M12 a second copy that someone worked on is kept after the merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isCreateBranch, twice: true });
    onshape.interfere({
      on: (call) => call.method === "GET" && call.path.endsWith("/workspaces"),
      lose: "request",
    });
    yield* world.apply;
    const { branchWorkspaceId } = yield* world.settled;
    const twin = onshape.branches().find(({ id }) => id !== branchWorkspaceId)!;
    onshape.edit(twin.id, "works on the copy", setValue("Boss", "depth", "9 mm"));
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    assert.deepEqual(
      onshape.branches().map(({ id }) => id),
      [twin.id],
    );
  }),
);

scenario("R9 a delete that arrives twice counts as done", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isDeleteFeature, twice: true });
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
  }),
);

scenario("R1 a new feature that arrives twice is caught", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    world.onshape.interfere({ on: isAdd, twice: true });
    yield* world.apply;
    const { state } = yield* world.settled;
    if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
    const { reason, mismatch } = state.failure;
    assert.deepEqual([reason, mismatch?.name, mismatch?.field], ["branch-changed", "Pocket", null]);
  }),
);

scenario("M6 a merge that arrives twice is reported as not fully checked", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({ on: isMerge, twice: true });
    const { state } = yield* applyAndMerge(world);
    assert.isTrue(state._tag === "merged" && state.unchecked);
    assert.deepEqual(summary(onshape.main().studio.features), everyKindInMain);
  }),
);

// The first send of a new part. T: it is added to what somebody else has put in its Part Studio
// meanwhile. Every way a branch can start is here, each with somebody who is faster.

const theirs = extrude("Theirs", "Their plate", "Origin", "4 mm");
const addsTheirs = ({ onshape }: World) =>
  onshape.edit(onshape.mainId, "adds a feature to the empty Part Studio", addLast(theirs));

/** Sends the new part to the empty Part Studio, up to where `apply` leaves it. */
const linkPart = Effect.fn("linkPart")(function* (world: World) {
  world.startPart(plate);
  yield* world.setTarget("here");
});

/** The batch stopped before its first write, and the part and their work are as they were. */
const expectRefused = Effect.fn("expectRefused")(function* (world: World) {
  const { onshape } = world;
  const { state } = yield* world.settled;
  assert.deepEqual(state, {
    _tag: "failed",
    failure: { _tag: "target-not-empty", featureCount: 1 },
  });
  assert.deepEqual(
    onshape.main().studio.features.map(({ name }) => name),
    [theirs.name],
  );
  assert.deepEqual(world.draft().workingFeatures, plate);
});
const writesOf = ({ onshape }: World) =>
  onshape.calls.filter(
    (call) =>
      call.method !== "GET" && !isAskWhy(call) && !isCreateBranch(call) && !isDeleteBranch(call),
  );

const firstSend = (
  title: string,
  run: (world: World) => Effect.Effect<void, unknown, Scope.Scope>,
) => scenario(`T ${title}`, run, []);

firstSend("a new part reaches its empty Part Studio, and then belongs to it", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    // There is no synced model for the new target and no original to download.
    world.comparing.missingBase = true;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(world.resumedShapes(), 0);
    assert.deepEqual(summary(world.onshape.main().studio.features), summary(plate));
    assert.strictEqual(world.draft().baseFeatures.length, plate.length);
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
  }),
);

firstSend("a save in another tab of the document changes nothing", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    world.onshape.edit(world.onshape.mainId, "saves another tab", (features) => features);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

firstSend("someone is faster than the first Apply, and than the one after Discard", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    addsTheirs(world);
    yield* world.apply;
    yield* expectRefused(world);
    yield* world.discard;
    yield* world.apply;
    yield* expectRefused(world);
    assert.deepEqual(writesOf(world), []);
  }),
);

firstSend("V9 someone is faster than the first Apply after an update", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    addsTheirs(world);
    yield* world.updateApp;
    yield* world.apply;
    yield* expectRefused(world);
    assert.deepEqual(writesOf(world), []);
  }),
);

firstSend("someone is faster than Merge", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    const sent = writesOf(world).length;
    addsTheirs(world);
    yield* world.merge;
    yield* expectRefused(world);
    assert.strictEqual(writesOf(world).length, sent);
  }),
);

for (const lose of ["answer", "request"] as const) {
  firstSend(`someone is faster than the retry after a lost ${lose}`, (world) =>
    Effect.gen(function* () {
      yield* linkPart(world);
      world.onshape.interfere({ on: isAdd, lose });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      addsTheirs(world);
      yield* world.apply;
      const { state } = yield* world.settled;
      // The first branch started empty, so going on there is fine. Merging it is not.
      if (state._tag === "ready-to-merge") yield* world.merge;
      yield* expectRefused(world);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }),
  );
}

firstSend("someone is faster than a branch whose creation was not heard of", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    world.onshape.interfere({
      on: isCreateBranch,
      before: Effect.sync(() => addsTheirs(world)),
      lose: "answer",
    });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    yield* world.apply;
    yield* expectRefused(world);
    assert.deepEqual(writesOf(world), []);
  }),
);

const REFUSED_SAVES = 6;
for (let nth = 1; nth <= REFUSED_SAVES; nth += 1) {
  firstSend(`someone is faster, and Weaver dies after save ${nth} of ${REFUSED_SAVES}`, (world) =>
    Effect.gen(function* () {
      yield* linkPart(world);
      addsTheirs(world);
      const died = yield* world.dieAfterSave(nth);
      const drive = Effect.andThen(world.apply, Effect.never);
      yield* Effect.raceFirst(died, drive);
      yield* world.restart;
      if ((yield* world.settled).state._tag === "interrupted") yield* world.apply;
      yield* expectRefused(world);
      assert.deepEqual(writesOf(world), []);
    }),
  );
}
firstSend("a refused first send makes the number of saves the scenarios above cut off", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    addsTheirs(world);
    yield* world.apply;
    yield* expectRefused(world);
    assert.strictEqual(world.saves(), REFUSED_SAVES);
  }),
);

firstSend("another link takes the part elsewhere, and nothing stays in the first place", (world) =>
  Effect.gen(function* () {
    const { onshape, elsewhere } = world;
    yield* linkPart(world);
    yield* world.apply;
    yield* world.settled;
    const old = world.draft().revision;
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "batch-in-progress");
    assert.strictEqual(onshape.branches().length, 1);

    yield* world.discard;
    assert.deepEqual(onshape.branches(), []);
    yield* world.setTarget("elsewhere");
    assert.strictEqual(yield* reasonOf(world.applyRevision(old)), "draft-changed");
    addsTheirs(world);
    const before = onshape.calls.length;
    yield* world.apply;
    const ready = yield* world.settled;
    assert.strictEqual(ready.state._tag, "ready-to-merge");
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    assert.deepEqual(summary(elsewhere.main().studio.features), summary(plate));
    assert.deepEqual(elsewhere.branches(), []);
    assert.strictEqual(onshape.calls.length, before, "the first place was asked or changed again");
    assert.deepEqual(
      onshape.main().studio.features.map(({ name }) => name),
      [theirs.name],
    );
  }),
);

firstSend("another link is refused while a send runs", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    const reached = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    world.onshape.interfere({
      on: isAdd,
      before: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(goOn))),
    });
    yield* world.apply;
    yield* Deferred.await(reached);
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "batch-in-progress");
    yield* Deferred.succeed(goOn, undefined);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.deepEqual(world.elsewhere.calls, []);
  }),
);

firstSend("a merge that was not heard of keeps the part from going to a second place", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "batch-in-progress");
    yield* world.discard;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
    assert.deepEqual(world.elsewhere.calls, []);
  }),
);

firstSend("a merge is remembered although a sync moved the draft on before it landed", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    yield* world.apply;
    yield* world.settled;
    world.syncOtherTab();
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    // The draft was newer than the merge, so it still says that Onshape has nothing.
    assert.deepEqual(world.draft().baseFeatures, []);
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
    assert.deepEqual(world.elsewhere.calls, []);
  }),
);

/**
 * The part landed in the first place, and the draft does not know. Applying again must not hide that, nor
 * call what is newer in the draft merged.
 */
const applyAgainAfterLanding = Effect.fn(function* (world: World) {
  assert.deepEqual(world.draft().baseFeatures, []);
  world.change(addLast(extrude("Newer", "Newer plate", "Origin", "2 mm")));
  const writes = writesOf(world).length;
  assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
  assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
  assert.strictEqual(writesOf(world).length, writes);
  assert.include(JSON.stringify(world.draft().workingFeatures), "Newer plate");
  assert.deepEqual(world.elsewhere.calls, []);
});

/** The part lands, but the draft was synced since it was sent, so it does not hear of it. */
const landWithoutTheDraft = Effect.fn(function* (world: World) {
  yield* linkPart(world);
  yield* world.apply;
  yield* world.settled;
  world.syncOtherTab();
  yield* world.merge;
  assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
  yield* world.merge;
  yield* world.landed;
  yield* world.refreshed;
});

firstSend("another Apply does not make Weaver forget a merge the draft was too new for", (world) =>
  Effect.gen(function* () {
    yield* landWithoutTheDraft(world);
    yield* applyAgainAfterLanding(world);
  }),
);

/** The merge's request is on its way for so long that Discard finds nothing of it in main. */
const discardBeforeTheMergeArrives = Effect.fn(function* (world: World, arrives: boolean) {
  const { onshape } = world;
  yield* linkPart(world);
  yield* world.apply;
  yield* world.settled;
  onshape.interfere({ on: isMerge, lose: "request" });
  yield* world.merge;
  assert.strictEqual((yield* world.settled).state._tag, "interrupted");
  const request = onshape.calls.find(isMerge)!;
  onshape.interfere({
    on: isDeleteBranch,
    before: Effect.sync(() => {
      if (arrives) onshape.arriveLate(request);
    }),
  });
  assert.strictEqual((yield* world.discard).state._tag, arrives ? "merged" : "discarded");
});

firstSend("a merge that landed while Discard ran keeps the part from a second place", (world) =>
  Effect.gen(function* () {
    yield* discardBeforeTheMergeArrives(world, true);
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
    assert.strictEqual((yield* world.read)?.state._tag, "merged");
    assert.deepEqual(world.elsewhere.calls, []);
    yield* world.refreshed;
    assert.deepEqual(summary(world.draft().baseFeatures), summary(plate));
  }),
);

firstSend(
  "a merge that was undone and restored in Onshape still counts after another Apply",
  (world) =>
    Effect.gen(function* () {
      yield* landWithoutTheDraft(world);
      const { onshape } = world;
      const landed = onshape.main().studio.features;
      onshape.edit(onshape.mainId, "undoes the merge", () => []);
      world.syncOtherTab();
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.edit(onshape.mainId, "restores the merged version", () => landed);
      yield* world.discard;
      yield* world.restart;
      assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "already-in-onshape");
      assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
      assert.deepEqual(world.elsewhere.calls, []);
    }),
);

firstSend("a part that was merged and then deleted in Onshape can be sent again", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    yield* applyAndMerge(world);
    const { onshape } = world;
    onshape.edit(onshape.mainId, "deletes every feature", () => []);
    world.sync();
    world.change(() => plate);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(summary(onshape.main().studio.features), summary(plate));
  }),
);

firstSend("a discarded send of an older API version holds nothing up", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    for (const _ of ["one update", "another"]) {
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
      yield* world.discard;
      yield* world.updateApp;
      world.syncOtherTab();
    }
    yield* world.setTarget("elsewhere");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.onshape.main().studio.features, []);
  }),
);

firstSend("a merge that never arrived keeps the part from nothing", (world) =>
  Effect.gen(function* () {
    yield* discardBeforeTheMergeArrives(world, false);
    addsTheirs(world);
    yield* world.setTarget("elsewhere");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(summary(world.elsewhere.main().studio.features), summary(plate));
  }),
);

firstSend("a first place that is gone does not hold the part", (world) =>
  Effect.gen(function* () {
    yield* discardBeforeTheMergeArrives(world, false);
    world.onshape.interfere({
      on: ({ path }) => path.endsWith("/currentmicroversion"),
      answer: { status: 404, body: { message: "No such document" } },
    });
    yield* world.setTarget("elsewhere");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

firstSend("an outdated window asks Onshape nothing before it is refused", (world) =>
  Effect.gen(function* () {
    yield* discardBeforeTheMergeArrives(world, false);
    const old = world.draft().revision;
    world.change((features) => features.slice(0, -1));
    const { length } = world.onshape.calls;
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere", old)), "draft-changed");
    assert.strictEqual(world.onshape.calls.length, length);
  }),
);

firstSend("a link to a Part Studio with features is refused, and the old one stays", (world) =>
  Effect.gen(function* () {
    yield* linkPart(world);
    const linked = world.draft();
    world.elsewhere.edit(world.elsewhere.mainId, "adds a feature", addLast(theirs));
    const refused = yield* Effect.flip(world.setTarget("elsewhere"));
    assert.deepEqual(refused, new CadTargetNotEmptyError({ featureCount: 1 }));
    assert.deepEqual(world.draft(), linked);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

// New values for a Variable Studio. The failures (V1 to V16) are in the lane's list for sending them.

const tableScenario = <E>(
  title: string,
  run: (world: World) => Effect.Effect<void, E, Scope.Scope>,
) => scenario(title, run, undefined, withSizes);
const conflict = (local: string, main: string | null) =>
  ({ _tag: "variable-value", table: "Sizes", name: "width", local, main }) as const;

tableScenario("V10 V2 a draft with nothing but a value is sent, merged and replaced", (world) =>
  Effect.gen(function* () {
    world.changeVariable();
    const merged = yield* applyAndMerge(world);
    assert.strictEqual(merged.state._tag, "merged");
    assert.deepEqual(sizesIn(world), newSizes);
    assert.deepEqual(world.draft().variableChanges, []);
    assert.deepEqual<unknown>(
      world.onshape.calls.filter(isTableWrite).map((call) => "body" in call && call.body),
      [[{ ...sizes[0], expression: "50 mm" }, ...sizes.slice(1)]],
    );
  }),
);

tableScenario(
  "V16 a row that an older version saved without its expression is never sent",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      onshape.interfere({ on: isTableWrite, lose: "request" });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      const before = onshape.calls.length;
      yield* world.rewriteSaved((text) => {
        const blank = text.replaceAll('"expression":"20 mm"', '"expression":" "');
        assert.notStrictEqual(blank, text);
        return blank;
      });
      yield* world.apply;
      yield* world.settled;
      const sent = onshape.calls.slice(before).filter(isTableWrite);
      assert.lengthOf(sent, 1);
      assert.notInclude(JSON.stringify(sent), '"expression":" "');
    }),
);

tableScenario(
  "V1 V8 what others did to the table stays, before the send and after its check",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const mainId = onshape.main().id;
      world.changeVariable();
      const gap = { name: "gap", type: "LENGTH", expression: "2 mm", description: "Theirs" };
      onshape.editTable(mainId, SIZES, ([width, height, half]) => [
        gap,
        { ...height!, expression: "22 mm" },
        { ...width!, description: "Wider soon" },
        half!,
      ]);
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.editTable(mainId, SIZES, (rows) =>
        rows.map((row) => (row.name === "gap" ? { ...row, expression: "3 mm" } : row)),
      );
      // Main has moved, so the first click makes a new branch, and only the second merges it.
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(onshape.main().tables[SIZES], [
        { ...gap, expression: "3 mm" },
        { ...sizes[1]!, expression: "22 mm" },
        { ...sizes[0]!, expression: "50 mm", description: "Wider soon" },
        sizes[2]!,
      ]);
    }),
);

for (const [title, change, wanted] of [
  ["another value", { expression: "44 mm" }, conflict("50 mm", "44 mm")],
  ["another type", { type: "ANY" }, conflict("50 mm", "40 mm")],
  ["another name", { name: "breadth" }, conflict("50 mm", null)],
] as const)
  tableScenario(
    `V4 a variable that got ${title} in main is a conflict, and nothing is written`,
    (world) =>
      Effect.gen(function* () {
        world.changeVariable();
        world.onshape.editTable(world.onshape.main().id, SIZES, ([width]) => [
          { ...width!, ...change },
        ]);
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.deepEqual(state, { _tag: "conflicted", conflicts: [wanted] });
        assert.isFalse(world.onshape.calls.some(isTableWrite));
      }),
  );

tableScenario("V4 V15 a table that is gone is a conflict, and so is a feature beside it", (world) =>
  Effect.gen(function* () {
    world.changeVariable();
    world.change(setValue("Fillet", "radius", "4 mm"));
    const mainId = world.onshape.main().id;
    world.onshape.edit(mainId, "changes the fillet", setValue("Fillet", "radius", "5 mm"));
    world.onshape.editTable(mainId, SIZES, () => null);
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "conflicted");
    if (state._tag !== "conflicted") return;
    assert.deepEqual(state.conflicts[0], conflict("50 mm", null));
    assert.strictEqual(state.conflicts[1]?._tag, "same-field");
    yield* world.discard;
    assert.deepEqual(world.onshape.branches(), []);
  }),
);

tableScenario("V13 a value main already has is no conflict and is not written again", (world) =>
  Effect.gen(function* () {
    world.changeVariable("width", " 50 mm");
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.editTable(world.onshape.main().id, SIZES, ([width, ...rest]) => [
      { ...width!, expression: "50 mm" },
      ...rest,
    ]);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.isFalse(world.onshape.calls.some(isTableWrite));
    assert.deepEqual(world.draft().variableChanges, []);
  }),
);

tableScenario(
  "V11 a value Onshape refuses says so in Onshape's words, and main is untouched",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable("width", "#nothing / 2");
      yield* world.apply;
      const { state } = yield* world.settled;
      const message = "Bad variable expression: #nothing / 2";
      const failure = {
        _tag: "rejected",
        step: "variables",
        operationIndex: null,
        status: 400,
        message,
      };
      assert.deepEqual(state, { _tag: "failed", failure } as CadBatchState);
      assert.deepEqual(world.onshape.main().tables[SIZES], sizes);
      yield* world.discard;
      assert.deepEqual(world.onshape.branches(), []);
    }),
);

tableScenario(
  "T1 a value somebody changes in main after the check is a conflict, not overwritten",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.editTable(onshape.main().id, SIZES, ([width, ...rest]) => [
        { ...width!, expression: "44 mm" },
        ...rest,
      ]);
      const theirs = onshape.main().tables[SIZES];
      yield* world.merge;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "conflicted",
        conflicts: [conflict("50 mm", "44 mm")],
      });
      assert.deepEqual(onshape.main().tables[SIZES], theirs);
      assert.isFalse(onshape.calls.some(isMerge));
    }),
);

for (const [title, name, wanted] of [
  ["T2 the same value", "width", ["50 mm", "20 mm"]],
  ["T3 another value", "height", ["50 mm", "33 mm"]],
] as const)
  tableScenario(`${title} saved to main in the moment of the merge is told, not hidden`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({
        on: isMerge,
        before: Effect.sync(() =>
          onshape.editTable(onshape.main().id, SIZES, (rows) =>
            rows.map((row) => (row.name === name ? { ...row, expression: "33 mm" } : row)),
          ),
        ),
      });
      yield* world.merge;
      const { state, checkedAgainst } = yield* world.landed;
      const values = onshape.main().tables[SIZES]!.map(({ expression }) => expression);
      assert.deepEqual(values.slice(0, 2), [...wanted]);
      assert.isTrue(state._tag === "merged" && state.unchecked);
      // The panel says that somebody saved just before the merge when these two differ.
      assert.isTrue("mergedInto" in state && state.mergedInto !== null);
      assert.isFalse("mergedInto" in state && state.mergedInto === checkedAgainst);
      // This send wrote to that Variable Studio too, so what they saved there can be gone.
      assert.lengthOf(("overwritten" in state && state.overwritten) || [], 1);
    }),
  );

for (const when of ["before", "after"] as const)
  tableScenario(
    `T4 work in another tab right ${when} the write of a table stops the send`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        onshape.interfere({
          on: isTableWrite,
          [when]: Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id)),
        });
        yield* world.apply;
        const failure = { _tag: "stopped", reason: "branch-changed" };
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure,
        } as CadBatchState);
        yield* world.discard;
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      }),
  );

/** Two features of the plate, so that something can happen between two writes. */
const twoEdits = (world: World) => {
  world.change(setValue("Fillet", "radius", "4 mm"));
  world.change(setValue("Boss", "depth", "9 mm"));
};
for (const [title, prepare] of [
  [
    "a table and a feature",
    (world) => {
      world.changeVariable();
      world.change(setValue("Fillet", "radius", "4 mm"));
    },
  ],
  ["two features", twoEdits],
] as const satisfies ReadonlyArray<readonly [string, (world: World) => void]>)
  for (const [what, disturb] of [
    ["another tab", (world, branch) => world.onshape.editElsewhere(branch)],
    [
      "another table",
      (world, branch) => world.onshape.editTable(branch, OUTER, (rows) => rows.slice(1)),
    ],
    [
      "a merge",
      (world, branch) =>
        world.onshape.editTable(branch, OUTER, (rows) => rows.slice(1), "Merge from their branch"),
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, (world: World, branch: OnshapeWorkspaceId) => void]
  >)
    tableScenario(`T7 work in ${what} between the writes of ${title} stops the send`, (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.editTable(onshape.main().id, OUTER, () => sizes);
        prepare(world);
        const isWrite = (call: OnshapeCall) => isTableWrite(call) || isUpdate(call);
        onshape.interfere({
          on: (call) => isUpdate(call) && onshape.calls.filter(isWrite).length > 1,
          before: Effect.sync(() => disturb(world, onshape.branches()[0]!.id)),
        });
        yield* world.apply;
        const failure = { _tag: "stopped", reason: "branch-changed" };
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure,
        } as CadBatchState);
      }),
    );

tableScenario("T8 a send that an older version began is finished by this one", (world) =>
  Effect.gen(function* () {
    world.changeVariable();
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({ on: isUpdate, lose: "request" });
    yield* world.apply;
    yield* world.settled;
    const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
    assert.lengthOf(saved.ownVersions, 1);
    delete saved.ownVersions;
    NodeFS.writeFileSync(world.file, JSON.stringify(saved));
    yield* world.restart;
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
  }),
);

tableScenario("T8 what others did in main before the send stops nothing", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.editElsewhere(onshape.main().id);
    twoEdits(world);
    onshape.editElsewhere(onshape.main().id);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

tableScenario("T8 a history that does not reach back to the start stops nothing", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.editElsewhere(onshape.main().id);
    twoEdits(world);
    const entry = { microversionId: "a".repeat(24), nextMicroversionId: "b".repeat(24) };
    onshape.interfere({
      on: isHistoryRead,
      answer: { status: 200, body: [{ ...entry, description: "Drawing 1 :: Add sheet" }] },
    });
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

for (const body of [[], { items: [] }])
  tableScenario(
    `T5 a history that says ${Array.isArray(body) ? "nothing" : "something else"} proves nothing`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        onshape.interfere({ on: isHistoryRead, answer: { status: 200, body } });
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.deepInclude(state._tag === "failed" && state.failure, {
          _tag: "rejected",
          step: "check",
        });
        assert.isFalse(onshape.calls.some(isMerge));
        yield* world.discard;
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      }),
  );

for (const [title, change] of [
  ["another value", { expression: "51 mm" }],
  ["another description", { description: "Changed on the branch" }],
] as const)
  tableScenario(
    `V9 a branch whose table has ${title} by the time of the check is never merged`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        // Onshape itself made something else of Weaver's write, so no version tells.
        const [width, ...rest] = sizes;
        const stored = [{ ...width!, expression: "50 mm", ...change }, ...rest];
        const variables = stored.map((row) => ({ ...row, value: "worked out" }));
        onshape.interfere({
          on: (call) => isTableRead(call) && onshape.calls.some(isTableWrite),
          answer: { status: 200, body: [{ variableStudioReference: null, variables }] },
        });
        yield* world.apply;
        const { state } = yield* world.settled;
        const failure = { _tag: "stopped", reason: "unexpected-result" };
        assert.deepEqual(state, { _tag: "failed", failure } as CadBatchState);
      }),
  );

for (const [title, on] of [
  ["right after the merge", isMerge],
  ["between two looks at main", (call: OnshapeCall) => isTableRead(call)],
] as const)
  tableScenario(`V2 a value that somebody takes back ${title} is never called merged`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const mainId = onshape.main().id;
      const setWidth = (expression: string) =>
        onshape.editTable(mainId, SIZES, ([width, ...rest]) => [
          { ...width!, expression },
          ...rest,
        ]);
      world.changeVariable();
      yield* world.apply;
      yield* world.settled;
      const takeBack = Effect.sync(() => setWidth("40 mm"));
      onshape.interfere({ on, ...(on === isMerge ? { after: takeBack } : { before: takeBack }) });
      yield* world.merge;
      yield* world.settled;
      // It also passes through this state, so the look at main has to be over.
      yield* Effect.sleep("50 millis");
      assert.strictEqual((yield* world.read)!.state._tag, "merged-unverified");
      assert.lengthOf(world.draft().variableChanges, 1);
      // Back again, and another look is enough.
      setWidth("50 mm");
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* world.refreshed;
      assert.deepEqual(world.draft().variableChanges, []);
      assert.lengthOf(onshape.calls.filter(isMerge), 1);
    }),
  );

for (const [title, lose, wanted] of [
  ["landed", "answer", "merged"],
  ["never arrived", "request", "ready-to-merge"],
] as const)
  tableScenario(`V12 a lost merge of nothing but a value that ${title} is told apart`, (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      yield* world.apply;
      yield* world.settled;
      world.onshape.interfere({ on: isMerge, lose });
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, wanted);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
  );

tableScenario("U1 V12 main shows a lost merge, and what else to look at cannot be read", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.changeVariable();
    world.change(addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
    yield* world.apply;
    const { plan } = yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    assert.deepEqual([...world.merges], []);
    // The list of features came before, with one that Onshape made for this batch.
    const from = onshape.calls.length;
    onshape.interfere({
      on: (call) => isVersionRead(call) && onshape.calls.slice(from).some(isListRead),
      answer: { status: 403, body: { message: "No access" } },
    });
    yield* Effect.exit(world.merge);
    assert.notStrictEqual((yield* world.settled).state._tag, "merged");
    assert.deepEqual([...world.merges], [plan.draftRevision]);
  }),
);

scenario("U1 what somebody puts into a temporary branch is not in main for it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(extrude("new-pocket", "Pocket", "Sketch", "2 mm")));
    yield* world.apply;
    const old = onshape.workspace((yield* world.settled).branchWorkspaceId!)!;
    // Main has changed since, so the batch starts over on another branch.
    onshape.edit(onshape.mainId, "Boss to 9 mm", setValue("Boss", "depth", "9 mm"));
    onshape.interfere({
      on: isCreateBranch,
      after: Effect.sync(() => {
        const next = onshape.branches().find(({ id }) => id !== old.id)!;
        onshape.edit(next.id, "merges the old branch", () => old.studio.features);
      }),
    });
    yield* world.merge;
    yield* world.settled;
    // Nor when the user has it checked.
    yield* world.merge;
    yield* world.settled;
    assert.isFalse(onshape.readMain().some(({ name }) => name === "Pocket"));
    assert.deepEqual([...world.merges], []);
  }),
);

scenario("U1 a part that is back in main from before says nothing of the one after it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(extrude("first-pocket", "Pocket", "Sketch", "2 mm")));
    yield* world.apply;
    const first = yield* world.settled;
    yield* world.merge;
    yield* world.refreshed;
    assert.deepEqual([...world.merges], [first.plan.draftRevision]);
    const withFirst = onshape.readMain();
    // Somebody takes it out, and the draft gets another feature of that name.
    onshape.edit(onshape.mainId, "deletes the pocket", () => plate);
    world.sync();
    world.change(addLast(extrude("second-pocket", "Pocket", "Sketch", "3 mm")));
    yield* world.apply;
    yield* world.settled;
    yield* world.discard;
    onshape.edit(onshape.mainId, "brings the pocket back", () => withFirst);
    assert.strictEqual(yield* reasonOf(world.apply), "edited-since-merge");
    assert.deepEqual([...world.merges], [first.plan.draftRevision]);
  }),
);

const withRadius = setValue("Fillet", "radius", "4 mm");
for (const [title, before, lose, meanwhile, wanted] of [
  [
    "never arrived, and somebody makes the same edit of a feature",
    "nothing",
    "request",
    "edit",
    "ready-to-merge",
  ],
  ["landed, where main had the edit of a feature already", "edit", "answer", "nothing", "merged"],
  [
    "never arrived, where main had the value already, and somebody saves",
    "value",
    "request",
    "save",
    "ready-to-merge",
  ],
] as const)
  tableScenario(`V12 a lost merge that ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const mainId = onshape.main().id;
      const edit = () => onshape.edit(mainId, "makes the same edit", withRadius);
      world.changeVariable();
      if (before !== "value") world.change(withRadius);
      if (before === "edit") edit();
      if (before === "value")
        onshape.editTable(mainId, SIZES, ([width, ...rest]) => [
          { ...width!, expression: "50 mm" },
          ...rest,
        ]);
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      onshape.interfere({ on: isMerge, lose });
      yield* world.merge;
      yield* world.settled;
      if (meanwhile === "edit") edit();
      if (meanwhile === "save") onshape.editElsewhere(mainId);
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, wanted);
    }),
  );

tableScenario("V1 somebody's work in any tab stops the send between two tables", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const second = "c".repeat(24);
    const unrelated = "f".repeat(24);
    const mainId = onshape.main().id;
    for (const table of [second, unrelated]) onshape.editTable(mainId, table, () => sizes);
    world.sync();
    world.changeVariable();
    world.changeVariable("width", "60 mm", second);
    onshape.interfere({
      on: (call) => isTableRead(call) && onshape.calls.some(isTableWrite),
      before: Effect.sync(() =>
        onshape.editTable(onshape.branches()[0]!.id, unrelated, (rows) => rows.slice(1)),
      ),
    });
    yield* world.apply;
    const failure = { _tag: "stopped", reason: "branch-changed" };
    assert.deepEqual((yield* world.settled).state, { _tag: "failed", failure } as CadBatchState);
    assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
  }),
);

tableScenario(
  "V1 a second table that somebody changes on the branch meanwhile is not written over",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const second = "c".repeat(24);
      onshape.editTable(onshape.main().id, second, () => sizes);
      world.sync();
      world.changeVariable();
      world.changeVariable("width", "60 mm", second);
      onshape.interfere({
        on: isTableWrite,
        after: Effect.sync(() =>
          onshape.editTable(onshape.branches()[0]!.id, second, ([width, ...rest]) => [
            { ...width!, description: "Theirs" },
            ...rest,
          ]),
        ),
      });
      yield* world.apply;
      const failure = { _tag: "stopped", reason: "branch-changed" };
      assert.deepEqual((yield* world.settled).state, { _tag: "failed", failure } as CadBatchState);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      // On its own both are sent.
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.strictEqual(onshape.main().tables[second]?.[0]?.expression, "60 mm");
    }),
);

for (const [title, refusal] of [
  ["is refused", { answer: { status: 403, body: { message: "no" } } }],
  ["is limited", { fail: new OnshapeBlockedError({ reason: "limited" }) }],
  ["is not readable", { fail: new OnshapeUnavailableError({ maybeSent: true }) }],
] as const)
  for (const [kind, feature, checked, discarded] of [
    [
      "nothing but a value",
      null,
      { _tag: "interrupted", during: "merging" },
      { _tag: "discarded", mayBeInMain: true },
    ],
    // Its id in main proves the merge, so only the look at the value is missing.
    [
      "a value and a new feature",
      addLast(fillet("new-fillet", "New fillet", "Boss", "1 mm")),
      "merged-unverified",
      "merged-unverified",
    ],
  ] as const)
    tableScenario(
      `V15 a table that ${title} after a lost merge of ${kind} does not hold the user`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          world.changeVariable();
          if (feature !== null) world.change(feature);
          yield* world.apply;
          yield* world.settled;
          onshape.interfere({ on: isMerge, lose: "answer" });
          yield* world.merge;
          yield* world.settled;
          for (let read = 0; read < 9; read += 1)
            onshape.interfere({ on: isTableRead, ...refusal });
          yield* world.merge;
          const { state } = yield* world.settled;
          assert.deepEqual<unknown>(typeof checked === "string" ? state._tag : state, checked);
          yield* world.discard;
          const after = (yield* world.read)!.state;
          assert.deepEqual<unknown>(typeof discarded === "string" ? after._tag : after, discarded);
          assert.deepEqual(onshape.branches(), []);
        }),
    );

tableScenario(
  "V12 a feature and a value that main had only one after the other are no merge",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const mainId = onshape.main().id;
      const before = onshape.main().studio.features;
      world.changeVariable();
      world.change(withRadius);
      yield* world.apply;
      yield* world.settled;
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      onshape.edit(mainId, "makes the same edit", withRadius);
      onshape.interfere({
        on: isTableRead,
        before: Effect.sync(() => {
          onshape.edit(mainId, "takes it back", () => before);
          onshape.editTable(mainId, SIZES, ([width, ...rest]) => [
            { ...width!, expression: "50 mm" },
            ...rest,
          ]);
        }),
      });
      yield* world.merge;
      const { state } = yield* world.settled;
      assert.deepEqual(state, { _tag: "interrupted", during: "merging" });
      // Nobody is at work now, so another look tells.
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    }),
);

for (const [status, body] of [
  [403, { message: "no" }],
  [200, [{ variableStudioReference: null }, { variableStudioReference: null }]],
] as const)
  tableScenario(`V15 a table that cannot be read (${status}) is not called deleted`, (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      world.onshape.interfere({ on: isTableRead, answer: { status, body } });
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "failed");
      if (state._tag !== "failed") return;
      const message = 'Weaver cannot read the Variable Studio "Sizes".';
      assert.deepInclude(state.failure, { _tag: "rejected", step: "check", message });
      assert.isFalse(world.onshape.calls.some(isTableWrite));
    }),
  );

scenario(
  "V1 only the tables with new values are written",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable("width", "50 mm", "c".repeat(24));
      yield* applyAndMerge(world);
      const touched = world.onshape.calls.filter(isTableWrite);
      assert.isNotEmpty(touched);
      assert.isTrue(touched.every(({ path }) => path.includes("c".repeat(24))));
      assert.deepEqual(world.onshape.main().tables[SIZES], sizes);
    }),
  undefined,
  (onshape) => {
    withSizes(onshape);
    onshape.editTable(onshape.main().id, "c".repeat(24), () => sizes);
  },
);

// Other Part Studios that a new value changes. The failures (O1 to O9) are in the lane's list for them.

const [SIDE, COVER, OUTER] = ["1", "2", "3"].map((digit) => digit.repeat(24)) as [
  string,
  string,
  string,
];
const isRead = (tab: string) => (call: OnshapeCall) => call.path.includes(`/e/${tab}/`);
const isListOf = (tab: string) => (call: OnshapeCall) => isListRead(call) && isRead(tab)(call);
const widthIn = (tables: Record<string, ReadonlyArray<FakeRow>>) =>
  tables[SIZES]?.find(({ name }) => name === "width")?.expression;

tableScenario(
  "O1 O2 every user is named, directly or through another table, and no other tab is",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      // Listed before the one it holds, so one look at each is not enough.
      const outermost = "8".repeat(24);
      for (const table of [outermost, OUTER])
        onshape.editTable(onshape.main().id, table, () => sizes.slice(0, 1));
      onshape.putInside(outermost, OUTER);
      onshape.putInside(OUTER, SIZES);
      onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
      onshape.addStudio({ tab: COVER, name: "Cover", uses: [outermost] });
      onshape.addStudio({ tab: "4".repeat(24), name: "Bolt", uses: [] });
      const reference = { referenceVersionId: "9".repeat(24) };
      onshape.addStudio({ tab: "6".repeat(24), name: "Fixed", uses: [SIZES], reference });
      onshape.addAssembly({ name: "Robot", copies: [] });
      world.changeVariable();
      yield* world.apply;
      const alsoChanges = {
        partStudios: ["Side plate", "Cover"],
        notChecked: [],
        assemblies: ["Robot"],
      };
      const ready = { ...READY, alsoChanges };
      assert.deepEqual((yield* world.settled).state, ready);
      yield* world.restart;
      assert.deepEqual((yield* world.read)!.state, ready);
      // Main moves, and by then one more uses it.
      onshape.addStudio({ tab: "7".repeat(24), name: "New", uses: [SIZES] });
      onshape.editElsewhere(onshape.main().id);
      yield* world.merge;
      const { state } = yield* world.settled;
      const partStudios = [...alsoChanges.partStudios, "New"];
      assert.deepEqual(state, { ...ready, alsoChanges: { ...alsoChanges, partStudios } });
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
);

const ofKind = (kind: string) => ({ btType: `BTMParameter${kind}`, parameterId: "input" });
const plainInputs = [
  { ...ofKind("Quantity-147"), expression: "5 mm" },
  { ...ofKind("Enum-145"), namespace: "", value: "BLIND" },
  { ...ofKind("QueryList-148"), queries: [] },
  { ...ofKind("String-149"), value: "width" },
  { ...ofKind("LookupTablePath-1419"), value: { standard: "ISO" } },
  { ...ofKind("FeatureList-1749"), featureIds: ["Other"] },
  { ...ofKind("Array-2025"), items: [{ parameters: [ofKind("Boolean-144")] }] },
];
const saying = (expression: string) => ({ parameters: [{ parameterId: "depth", expression }] });
for (const [title, feature, isNamed] of [
  ["U1 uses none of its sizes", saying("5 mm"), false],
  ["U4 uses a longer name", saying("#width2 + #my_width"), false],
  ["U2 uses a size of the table around it", saying("2 * #outer"), true],
  ["U2 has a custom feature", { ...saying("5 mm"), namespace: "d1::v2::e3::m4" }, true],
  ["U2 has a plain input of every other kind", { parameters: plainInputs }, false],
  [
    "U2 takes a sketch from another tab",
    { parameters: [ofKind("ReferencePartStudio-3302")] },
    true,
  ],
  ["U2 has an input that is configured", { parameters: [ofKind("Configured-2222")] }, true],
  ["U2 takes a part from another tab", { ...saying("5 mm"), featureType: "importDerived" }, true],
] as const)
  tableScenario(`${title}: a Part Studio is ${isNamed ? "" : "not "}said to change`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const outer = { name: "outer", type: "LENGTH", expression: "7 mm", description: "" };
      onshape.editTable(onshape.main().id, OUTER, () => [outer]);
      onshape.putInside(OUTER, SIZES);
      // U3: all its features are listed, wherever the bar stands.
      const isRolledBack = true;
      onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [OUTER], feature, isRolledBack });
      onshape.addStudio({ tab: COVER, name: "Cover", uses: [SIZES] });
      world.changeVariable();
      onshape.interfere({ on: isListOf(COVER), fail: limited });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "failed");
      yield* world.restart;
      yield* world.apply;
      const side = isNamed ? ["Side plate"] : [];
      const alsoChanges = { partStudios: [...side, "Cover"], notChecked: side };
      const ready = { ...READY, alsoChanges };
      assert.deepEqual((yield* world.settled).state, ready);
      // U5
      assert.lengthOf(onshape.calls.filter(isListOf(SIDE)), 1);
      assert.lengthOf(onshape.calls.filter(isListOf(COVER)), 2);
    }),
  );

tableScenario("U1 nobody is named when no other Part Studio uses the table", (world) =>
  Effect.gen(function* () {
    const feature = saying("5 mm");
    world.onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES], feature });
    world.changeVariable();
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, READY);
  }),
);

tableScenario("U2 a table whose sizes Onshape does not list counts as used", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES], feature: saying("5 mm") });
    const unlisted = { variableStudioReference: { referenceElementId: SIZES } };
    onshape.interfere({
      on: (call) => isTableRead(call) && isRead(SIDE)(call),
      answer: { status: 200, body: [unlisted, { variableStudioReference: null }] },
    });
    world.changeVariable();
    yield* world.apply;
    const { state } = yield* world.settled;
    const alsoChanges = { partStudios: ["Side plate"], notChecked: [] };
    assert.deepEqual(state, { ...READY, alsoChanges });
  }),
);

tableScenario(
  "O3 a feature that breaks elsewhere stops the merge and is named with its reason",
  (world) =>
    Effect.gen(function* () {
      world.onshape.addStudio({
        tab: SIDE,
        name: "Side plate",
        uses: [SIZES],
        status: (tables) => (widthIn(tables) === "50 mm" ? "ERROR" : "OK"),
      });
      world.changeVariable();
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "failed");
      if (state._tag !== "failed" || state.failure._tag !== "other-part-studio")
        return assert.fail(describeState(state));
      assert.strictEqual(state.failure.name, "Side plate");
      assert.deepInclude(state.failure.problems[0], {
        name: "Side plate extrude",
        reason: "Extrude too thin",
      });
      assert.isNull(world.shape());
      yield* world.discard;
      assert.deepEqual(world.onshape.branches(), []);
      assert.deepEqual(
        sizesIn(world),
        sizes.map(({ name, expression }) => `${name} ${expression}`),
      );
    }),
);

tableScenario("O3 what was broken there before does not stop the merge", (world) =>
  Effect.gen(function* () {
    world.onshape.addStudio({
      tab: SIDE,
      name: "Side plate",
      uses: [SIZES],
      status: () => "ERROR",
    });
    world.changeVariable();
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

const breaksSide = {
  tab: SIDE,
  name: "Side plate",
  uses: [SIZES],
  status: (tables: Parameters<typeof widthIn>[0]) =>
    widthIn(tables) === "50 mm" ? ("ERROR" as const) : ("OK" as const),
};

tableScenario("O3 a feature that main says nothing about is not taken for a broken one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addStudio(breaksSide);
    const isMain = (call: OnshapeCall) => call.path.includes(onshape.main().id);
    onshape.interfere({
      on: (call) => isListOf(SIDE)(call) && isMain(call),
      answer: {
        status: 200,
        body: {
          features: [{ featureId: "Theirs", featureType: "extrude", name: "Side plate extrude" }],
          featureStates: {},
          rollbackIndex: 1,
          isComplete: true,
          sourceMicroversion: onshape.main().microversion,
        },
      },
    });
    world.changeVariable();
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag === "failed" && state.failure._tag, "other-part-studio");
  }),
);

for (const hasMoved of [true, false])
  tableScenario(
    hasMoved
      ? "O3 one that somebody deleted from main meanwhile cannot break there"
      : "O3 a main that says it lacks one, and has not changed, excuses nothing",
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.addStudio(breaksSide);
        onshape.interfere({
          on: (call) => isListOf(SIDE)(call) && call.path.includes(onshape.main().id),
          before: Effect.sync(() => hasMoved && onshape.editElsewhere(onshape.main().id)),
          answer: { status: 404, body: { message: "Not found." } },
        });
        world.changeVariable();
        yield* world.apply;
        const { state } = yield* world.settled;
        if (hasMoved) return assert.strictEqual(state._tag, "ready-to-merge");
        const failure = { _tag: "other-part-studio", name: "Side plate", problems: [] } as const;
        assert.deepEqual(state, { _tag: "failed", failure });
      }),
  );

tableScenario("O4 a table whose contents nobody can tell apart stops the send", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.editTable(onshape.main().id, OUTER, () => sizes.slice(0, 1));
    onshape.putInside(OUTER, SIZES);
    onshape.addStudio({ ...breaksSide, uses: [OUTER] });
    const table = { variableStudioReference: null, variables: [] };
    onshape.interfere({
      on: (call) => isTableRead(call) && isRead(OUTER)(call),
      answer: { status: 200, body: [table, table] },
    });
    world.changeVariable();
    yield* world.apply;
    const failure = { _tag: "other-part-studio", name: "Table 3", problems: [] } as const;
    assert.deepEqual((yield* world.settled).state, { _tag: "failed", failure });
  }),
);

tableScenario("O3 one whose rollback bar hides features is named as not checked", (world) =>
  Effect.gen(function* () {
    const status = () => "UNKNOWN" as const;
    world.onshape.addStudio({
      tab: SIDE,
      name: "Side plate",
      uses: [SIZES],
      status,
      isRolledBack: true,
    });
    world.changeVariable();
    yield* world.apply;
    const alsoChanges = { partStudios: ["Side plate"], notChecked: ["Side plate"] };
    const { state } = yield* world.settled;
    assert.deepEqual(state, { ...READY, alsoChanges });
  }),
);

for (const [title, on] of [
  ["what it uses", (call: OnshapeCall) => isTableRead(call) && isRead(SIDE)(call)],
  ["its features", (call: OnshapeCall) => isListRead(call) && isRead(SIDE)(call)],
] as const)
  tableScenario(
    `O4 a Part Studio that refuses to show ${title} stops the send, which can go on`,
    (world) =>
      Effect.gen(function* () {
        world.onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
        world.onshape.interfere({ on, answer: { status: 403, body: { message: "no" } } });
        world.changeVariable();
        yield* world.apply;
        const failure = { _tag: "other-part-studio", name: "Side plate", problems: [] } as const;
        assert.deepEqual((yield* world.settled).state, { _tag: "failed", failure });
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.strictEqual(state._tag, "ready-to-merge");
        assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
        assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      }),
  );

tableScenario(
  "O5 when the reads run out, the next try does not look again at what it has seen",
  (world) =>
    Effect.gen(function* () {
      world.onshape.addStudio({ ...breaksSide, status: () => "OK", isRolledBack: true });
      world.onshape.addStudio({ tab: COVER, name: "Cover", uses: [SIZES] });
      world.onshape.interfere({ on: isListOf(COVER), fail: limited });
      world.changeVariable();
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepInclude(state, { _tag: "failed" });
      if (state._tag === "failed")
        assert.deepInclude(state.failure, { _tag: "onshape", during: "checking" });
      yield* world.restart;
      yield* world.apply;
      const alsoChanges = { partStudios: ["Side plate", "Cover"], notChecked: ["Side plate"] };
      const ready = { ...READY, alsoChanges };
      assert.deepEqual((yield* world.settled).state, ready);
      assert.lengthOf(world.onshape.calls.filter(isListOf(SIDE)), 1);
      assert.lengthOf(world.onshape.calls.filter(isListOf(COVER)), 2);
    }),
);

tableScenario("O7 O8 nobody else is looked at when no value has to be written", (world) =>
  Effect.gen(function* () {
    world.onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.changeVariable();
    world.onshape.editTable(world.onshape.main().id, SIZES, ([width, ...rest]) => [
      { ...width!, expression: "50 mm" },
      ...rest,
    ]);
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, READY);
    assert.isFalse(world.onshape.calls.some(isRead(SIDE)));
  }),
);

// Parts that an assembly loses. The failures (L1 to L10) are in the lane's list for this warning.

/** Assembly 1 has two copies of what the boss makes. */
const twoSpacers = {
  name: "Assembly 1",
  copies: [
    { name: "Spacer <1>", madeBy: OnshapeFeatureId.make("Boss") },
    { name: "Spacer <2>", madeBy: OnshapeFeatureId.make("Boss") },
    { name: "Plate <1>", madeBy: OnshapeFeatureId.make("Extrude/1+0") },
  ],
};
const spacersLost = {
  lostParts: [{ assembly: "Assembly 1", part: "Spacer", copies: 2 }],
  isComplete: true,
};

const listsParts = ({ path }: OnshapeCall) => path.startsWith("/parts/");
const configuration = ({ path }: OnshapeCall) => path.endsWith("/configuration");

for (const count of [1, 35]) {
  scenario(`W1 changing a radius skips the assembly scan (tabs: ${count})`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      for (let i = 0; i < count; i++) onshape.addAssembly(twoSpacers);
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const { state, checkedBranch, checkedAgainst } = yield* world.settled;
      assert.deepEqual(state, READY);
      assert.isFalse(onshape.calls.some(isAssemblyRead));
      assert.isFalse(onshape.calls.some(isTabsRead));
      const versions = onshape.calls.filter(listsParts).map(({ path }) => path.split("/")[5]);
      assert.deepEqual(versions, [checkedBranch!, checkedAgainst!]);
      const { documentId, elementId } = world.draft().manifest!.source;
      assert.deepEqual(
        onshape.calls.filter(configuration).map(({ path }) => path),
        [`/elements/d/${documentId}/m/${checkedAgainst}/e/${elementId}/configuration`],
      );
    }),
  );
}

scenario("W2 W4 a replacement on newer main still costs the assembly both copies", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addAssembly(twoSpacers);
    onshape.edit(onshape.mainId, "changes a size", setValue("Fillet", "radius", "4 mm"));
    world.change(all(remove("Boss"), addLast(extrude("new", "New", "Sketch", "5 mm"))));
    yield* world.apply;
    const { state } = yield* world.settled;
    const shape = { _tag: "not-compared", reason: "newer-main" } satisfies CadShapeCheck;
    assert.deepEqual(state, { ...READY, shape, assemblies: spacersLost });
    assert.isTrue(
      onshape.calls
        .filter(listsParts)
        .some(({ path }) => path.includes(onshape.main().microversion)),
    );
  }),
);

for (const [reason, change] of [
  ["a different identity", { partIdentity: "replacement" }],
  ["no identity", { partIdentity: null }],
  ["a hidden sheet", { isHidden: true, bodyType: "sheet" }],
  ["a configuration", { configurationId: "large" }],
  ["an earlier version", { microversionId: "f".repeat(24) }],
  ["a missing id", { partId: "" }],
] as const) {
  scenario(`W2 W3 an id with ${reason} cannot clear a loss`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addAssembly(twoSpacers);
      onshape.interfere({
        on: listsParts,
        answer: ({ path }) => ({
          status: 200,
          body: ["Extrude/1+0", "Boss"].map((partId) => ({
            partId,
            partIdentity: `identity of ${partId}`,
            bodyType: "solid",
            configurationId: "",
            microversionId: path.split("/")[5]!,
            elementId: path.split("/")[7]!,
            ...(partId === "Boss" && change),
          })),
        }),
      });
      world.change(remove("Boss"));
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, { ...READY, assemblies: spacersLost });
    }),
  );
}

for (const [reason, body] of [
  ["a configured copy", { configurationParameters: [{ name: "Size" }] }],
  ["an unknown configuration", {}],
  ["a version mismatch", { configurationParameters: [], microversionSkew: true }],
] as const) {
  scenario(`W7 matching default parts still require a scan with ${reason}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const copy = {
        id: "other size",
        name: "Spacer <1>",
        elementId: "e".repeat(24),
        documentId: "d".repeat(24),
        configuration: "large",
      };
      onshape.addAssembly({ name: "Robot", copies: [], others: [copy] });
      onshape.interfere({ on: configuration, answer: { status: 200, body } });
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const lostParts = [{ assembly: "Robot", part: "Spacer", copies: 1 }];
      assert.deepEqual((yield* world.settled).state, {
        ...READY,
        assemblies: { lostParts, isComplete: true },
      });
    }),
  );
}

for (const [reason, on] of [
  ["a refused configuration read", configuration],
  ["a missing studio", listsParts],
] as const) {
  scenario(`W3 W6 ${reason} cannot clear an unread assembly`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addAssembly(twoSpacers);
      onshape.interfere({
        on: (call) => on(call) && call.path.includes(onshape.main().microversion),
        answer: { status: 404, body: [] },
      });
      for (let i = 0; i < 2; i++) onshape.interfere({ on: isAssemblyRead, lose: "answer" });
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const assemblies = { lostParts: [], isComplete: false };
      assert.deepEqual((yield* world.settled).state, { ...READY, assemblies });
    }),
  );
}

scenario(
  "L1 L6 L8 a part that an assembly loses is named, and can be merged all the same",
  (world) =>
    Effect.gen(function* () {
      world.onshape.addAssembly(twoSpacers);
      world.change(remove("Boss"));
      yield* world.apply;
      const ready = { ...READY, assemblies: spacersLost };
      assert.deepEqual((yield* world.settled).state, ready);
      assert.isNotNull(world.shape());

      yield* world.restart;
      assert.deepEqual((yield* world.read)!.state, ready);
      // The merge never arrived, so the same batch is offered again.
      world.onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      assert.deepEqual((yield* world.settled).state, ready);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
);

scenario(
  "L2 L3 L9 copies that this send does not touch are left out, and none counts twice",
  (world) =>
    Effect.gen(function* () {
      const other = { type: "Part", suppressed: false, name: "Bolt <1>" };
      const here = { documentId: "d".repeat(24), elementId: "e".repeat(24) };
      const others = [
        { ...other, id: "other tab", ...here, elementId: "7".repeat(24) },
        { ...other, id: "other document", ...here, documentId: "7".repeat(24) },
        { ...other, id: "fixed version", ...here, documentVersion: "7".repeat(24) },
        // Assembly 1, which is a tab of its own.
        { ...other, id: "inside", type: "Assembly", ...here, elementId: "0".padStart(24, "5") },
      ];
      world.onshape.addAssembly(twoSpacers);
      const madeBy = OnshapeFeatureId.make("long-gone");
      const copies = [{ name: "Gone before <1>", madeBy }];
      world.onshape.addAssembly({ name: "Robot", copies, others });
      world.change(remove("Boss"));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(state, { ...READY, assemblies: spacersLost });
    }),
);

scenario("L1 two parts of one name are two, and one without a name is still counted", (world) =>
  Effect.gen(function* () {
    const [boss, fillet] = ["Boss", "Fillet"].map((id) => OnshapeFeatureId.make(id));
    world.onshape.addAssembly({
      name: "Assembly 1",
      copies: [
        { name: "Pin <1>", madeBy: boss! },
        { name: "Pin <2>", madeBy: fillet! },
      ],
    });
    world.onshape.addAssembly({ name: "Assembly 2", copies: [{ name: "", madeBy: boss! }] });
    world.change((features) => remove("Fillet")(remove("Boss")(features)));
    yield* world.apply;
    const { state } = yield* world.settled;
    const pin = { assembly: "Assembly 1", part: "Pin", copies: 1 };
    const lostParts = [pin, pin, { assembly: "Assembly 2", part: null, copies: 1 }];
    const assemblies = { lostParts, isComplete: true };
    assert.deepEqual(state, { ...READY, assemblies });
  }),
);

scenario("L2 a part that comes back in main meanwhile is not blamed on this send", (world) =>
  Effect.gen(function* () {
    const madeBy = OnshapeFeatureId.make("Late");
    world.onshape.addAssembly({ name: "Assembly 1", copies: [{ name: "Late <1>", madeBy }] });
    const { id: mainId, microversion } = world.onshape.main();
    world.onshape.interfere({
      on: (call) => isAssemblyRead(call) && call.path.includes(microversion),
      before: Effect.sync(() =>
        world.onshape.edit(
          mainId,
          "adds the part",
          addLast(fillet("Late", "Late", "Boss", "1 mm")),
        ),
      ),
    });
    // An unrelated part disappears, so the assemblies need checking.
    world.change(remove("Boss"));
    yield* world.apply;
    const { state } = yield* world.settled;
    // Main is looked at as it was, and there the copy had no part either.
    assert.deepEqual(state, READY);
  }),
);

for (const [title, on, isLostNamed] of [
  ["the tabs cannot be listed", isTabsRead, false],
  ["one assembly cannot be read", isAssemblyRead, true],
] as const) {
  for (const interference of [
    { fail: new OnshapeBlockedError({ reason: "limited" }) },
    { answer: { status: 403, body: { message: "no" } } },
    { answer: { status: 200, body: { rootAssembly: "something else" } } },
    { lose: "answer" },
  ] as const) {
    scenario(
      `L4 L5 ${title} (${Object.keys(interference)[0]}), which is said, and the rest goes on`,
      (world) =>
        Effect.gen(function* () {
          world.onshape.addAssembly({ name: "Broken", copies: [] });
          world.onshape.addAssembly(twoSpacers);
          // Both attempts at this read fail. Other assemblies still answer.
          let path: string | undefined;
          const sameRead = (call: OnshapeCall) => on(call) && (path ??= call.path) === call.path;
          for (let i = 0; i < 2; i++) world.onshape.interfere({ on: sameRead, ...interference });
          world.change(remove("Boss"));
          yield* world.apply;
          const { lostParts } = spacersLost;
          const assemblies = { lostParts: isLostNamed ? lostParts : [], isComplete: false };
          const { state } = yield* world.settled;
          assert.deepEqual(state, { ...READY, assemblies });
          assert.isNotNull(world.shape());
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
        }),
    );
  }
}

scenario("L7 the warning goes when main has moved and the new check finds nothing", (world) =>
  Effect.gen(function* () {
    world.onshape.addAssembly(twoSpacers);
    world.change(remove("Boss"));
    yield* world.apply;
    assert.property((yield* world.settled).state, "assemblies");
    world.onshape.emptyAssemblies();
    yield* world.merge;
    assert.deepEqual((yield* world.settled).state, READY);
  }),
);

// The rebuilt shape

scenario("shape: the user sees the checked branch before merging, and main afterwards", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    yield* world.apply;
    const { batchId, checkedBranch, state } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge");
    assert.deepEqual(world.shape(), { batchId, microversionId: checkedBranch! });
    assert.deepEqual(world.shapesSaved, [`model/gltf-binary at ${checkedBranch}`]);
    yield* world.merge;
    yield* world.landed;
    yield* world.refreshed;
    assert.isNull(world.shape());
  }),
);

scenario(
  "shape: the checked branch's stays until the refresh after the merge is through",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const { batchId, checkedBranch } = yield* world.settled;
      let during: unknown = "not looked";
      world.beforeSync(() => void (during = world.shape()));
      yield* world.merge;
      yield* world.refreshed;
      assert.deepEqual(during, { batchId, microversionId: checkedBranch! });
      assert.isNull(world.shape());
    }),
);

scenario(
  "shape: a merge that nobody could check keeps it over a restart, until main is here",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const { batchId } = yield* world.settled;
      onshape.interfere({
        on: isMerge,
        after: Effect.sync(() =>
          onshape.interfere({ on: () => true, fail: new OnshapeSignedOutError() }),
        ),
      });
      const { through } = yield* follow(world);
      yield* world.merge;
      yield* through("merged-unverified");
      yield* world.restart;
      assert.strictEqual((yield* world.read)!.state._tag, "merged-unverified");
      // The panel shows it as soon as the user has it checked.
      assert.strictEqual(world.shape()?.batchId, batchId);
      yield* world.merge;
      yield* world.refreshed;
      assert.isNull(world.shape());
    }),
);

scenario("shape: a lost merge that lands during Discard keeps it until main's is here", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const { batchId } = yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    yield* world.settled;
    const request = onshape.calls.find(isMerge)!;
    onshape.interfere({
      on: isDeleteBranch,
      before: Effect.sync(() => onshape.arriveLate(request)),
    });
    let during: unknown = "not looked";
    world.beforeSync(() => void (during = world.shape()));
    assert.strictEqual((yield* world.discard).state._tag, "merged");
    yield* world.refreshed;
    assert.deepInclude(during, { batchId });
    assert.isNull(world.shape());
  }),
);

scenario("the assembly is brought up to a merge before the part is read again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    yield* world.refreshed;
    assert.deepEqual(
      onshape.events.filter((event) => /^Weaver: (brings|refreshes)/.test(event)),
      ["Weaver: brings the robot up to main", "Weaver: refreshes the draft from main"],
    );
  }),
);

scenario(
  "shape: the panel hears of it for as long as it is there, also when newer work stays",
  (world) =>
    Effect.gen(function* () {
      const { heard, through } = yield* follow(world);
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      world.change(setValue("Fillet", "radius", "5 mm"));
      yield* world.merge;
      yield* through("merged");
      const said = heard
        .filter(({ state }) => state._tag.startsWith("merged"))
        .map(({ hasBranchShape = false }) => hasBranchShape);
      assert.isTrue(said[0]);
      assert.isFalse(said.at(-1));
      assert.isNull(world.shape());
      yield* world.restart;
      assert.notProperty(yield* world.read, "hasBranchShape");
    }),
);

scenario("shape: a merge that main cannot be refreshed from leaves none", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.edit(onshape.mainId, "Fillet to 6 mm", setValue("Fillet", "radius", "6 mm")),
      ),
    });
    const { through } = yield* follow(world);
    yield* world.merge;
    yield* through("merged");
    assert.isNull(world.shape());
  }),
);

scenario("shape: one left behind by a server that ended goes with the next start", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    world.breakModels("die");
    yield* world.merge;
    yield* world.refreshed;
    assert.isNotNull(world.shape(), "it had to stay for this to mean anything");
    world.breakModels(false);
    yield* world.restart;
    assert.strictEqual((yield* world.read)!.state._tag, "merged");
    assert.isNull(world.shape());
  }),
);

const hole = (id: string, name: string) =>
  feature(id, "hole", name, [pick("Boss"), quantity("holeDiameterV3", "4 mm")]);

scenario("shape: it knows the faces of new holes, and nothing else is asked", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(
      all(
        setValue("Vheight", "lengthValue", "35 mm"),
        addLast(hole("new-hole", "Hole 1")),
        addLast(decodeFeature({ ...hole("new-off", "Hole 2"), suppressed: true })),
      ),
    );
    yield* world.apply;
    const { featureIds, state } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
    const built = featureIds[OnshapeFeatureId.make("new-hole")]!;
    assert.deepEqual([...world.faceMakers()], [[`face of ${built}`, [built]]]);
    const asked = onshape.calls.filter(isAskWhy);
    assert.strictEqual(asked.length, 1);
    assert.notInclude(JSON.stringify(asked), "new-hole");
  }),
);

scenario("shape: without a new hole Onshape is not asked who made the faces", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    yield* world.apply;
    yield* world.settled;
    assert.isNotNull(world.shape());
    assert.isFalse(world.onshape.calls.some(isAskWhy));
  }),
);

scenario(
  "shape: Onshape never answers what a new hole made, and Apply goes on after a while",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addLast(hole("new-hole", "Hole 1")));
      const asked = yield* Deferred.make<void>();
      onshape.interfere({
        on: isAskWhy,
        before: Deferred.succeed(asked, undefined).pipe(Effect.andThen(never)),
      });
      yield* Effect.gen(function* () {
        yield* world.apply;
        yield* Deferred.await(asked);
        yield* TestClock.adjust("29 seconds");
        assert.strictEqual((yield* world.read)!.state._tag, "checking");
        yield* TestClock.adjust("1 second");
      }).pipe(Effect.provide(TestClock.layer()));
      assert.deepEqual((yield* world.settled).state, READY);
      assert.isNotNull(world.shape(), "the shape is saved without them");
      assert.strictEqual(world.faceMakers().size, 0);
    }),
);

scenario("shape: a block on the hole question comes too late to cost the shape", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addLast(hole("new-hole", "Hole 1")));
    // Anything meant to run beside the shape's first read gets its turn here.
    onshape.interfere({
      on: ({ path }) => path.endsWith("/gltf"),
      before: Effect.yieldNow.pipe(Effect.repeat({ times: 50 }), Effect.asVoid),
    });
    // Once Onshape blocks one call, the app sends no other.
    const blocked = new OnshapeBlockedError({ reason: "blocked" });
    onshape.interfere({
      on: isAskWhy,
      before: Effect.sync(() => {
        for (let call = 0; call < 5; call += 1)
          onshape.interfere({ on: isShapeRead, fail: blocked });
      }),
      fail: blocked,
    });
    yield* world.apply;
    assert.deepEqual((yield* world.settled).state, READY);
    assert.isNotNull(world.shape());
    // The assembly check can ask about main later. The branch shape must already be here.
    const branch = onshape.branches()[0]!.microversion;
    const reads = onshape.calls.filter((call) => isShapeRead(call) && call.path.includes(branch));
    assert.isTrue(isAskWhy(reads.at(-1)!), "the shape was read after the hole question");
  }),
);

const CORNER = {
  min: [0.01, 0.02, 0],
  max: [0.03, 0.03, 0.006],
  off: 0.004,
  material: "less",
  faceIds: ["JHD"],
} as const;
const differsAt = (...featureIds: ReadonlyArray<string>) =>
  ({
    _tag: "differs",
    places: [{ ...CORNER, featureIds: featureIds.map((id) => OnshapeFeatureId.make(id)) }],
    placeCount: 1,
    parts: { here: 1, onshape: 1 },
  }) satisfies CadShapeCheck;

scenario(
  "S1 S3 S10 the draft that was sent is held against the shape that was read anyway",
  (world) =>
    Effect.gen(function* () {
      const { onshape, comparing } = world;
      world.change(addLast(hole("new-hole", "Hole 1")));
      const sent = world.draft();
      comparing.check = differsAt("new-hole", "Extrude");
      onshape.interfere({
        on: isAdd,
        // Someone goes on while it is sent, and Onshape warns about the hole without a word.
        after: Effect.sync(() => {
          world.change(setValue("Fillet", "radius", "4 mm"));
          onshape.forceState("Hole 1", "WARNING");
        }),
      });
      yield* world.apply;
      const { state, plan, featureIds } = yield* world.settled;
      const holeId = featureIds[OnshapeFeatureId.make("new-hole")]!;
      if (state._tag !== "ready-to-merge") return assert.fail(describeState(state));
      assert.deepEqual(state.shape, differsAt(holeId, "Extrude"));
      assert.deepEqual(warningsOf(state), [
        [
          "Hole 1",
          "WARNING",
          "Onshape gave no reason, but its shape differs from the one built here around (20, 25, 3) mm.",
        ],
      ]);
      const [asked, ...more] = comparing.asked;
      assert.strictEqual(more.length, 0);
      assert.strictEqual(asked!.draft.workingFeatures, sent.workingFeatures);
      assert.deepEqual(asked!.base, plan.source);
      assert.isFalse(asked!.isOnNewerMain);
      assert.strictEqual(asked!.onshape.modelId, "what Onshape rebuilt");
      // The user may merge all the same: Onshape's shape is the real one.
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
);

scenario(
  "S4 what the comparison said is still there after a restart and a merge that got lost",
  (world) =>
    Effect.gen(function* () {
      world.comparing.check = differsAt();
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepInclude(state, { shape: differsAt() });
      world.onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      yield* world.restart;
      assert.deepEqual((yield* world.merge).state, state);
      assert.strictEqual(world.comparing.asked.length, 1);
    }),
);

for (const [title, edit, shape] of [
  [
    "another part of the document changed in main",
    (features: ReadonlyArray<OnshapeFeature>) => features,
    { _tag: "same" },
  ],
  [
    "this part changed in main",
    addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")),
    { _tag: "not-compared", reason: "newer-main" },
  ],
  [
    "a pick that has nothing but its id changed in main",
    drawnWith("JB"),
    { _tag: "not-compared", reason: "newer-main" },
  ],
] as const) {
  scenario(
    `S3 S5 ${title} before the send`,
    (world) =>
      Effect.gen(function* () {
        const { onshape, comparing } = world;
        world.change(setValue("Fillet", "radius", "4 mm"));
        onshape.edit(onshape.mainId, "saves", edit);
        yield* world.apply;
        assert.deepInclude((yield* world.settled).state, { _tag: "ready-to-merge", shape });
        assert.deepEqual(
          comparing.asked.map(({ isOnNewerMain }) => isOnNewerMain),
          shape._tag === "same" ? [true] : [],
        );
      }),
    [...plate, drawnSketch],
  );
}

for (const [title, interference] of [
  ["refuses to say", { fail: new OnshapeBlockedError({ reason: "limited" }) }],
  ["does not answer", { lose: "answer" }],
] as const) {
  scenario(`shape: Onshape ${title} what a new hole made, and Apply works all the same`, (world) =>
    Effect.gen(function* () {
      world.change(addLast(hole("new-hole", "Hole 1")));
      world.onshape.interfere({ on: isAskWhy, ...interference });
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, READY);
      assert.isNotNull(world.shape(), "the shape is saved without them");
      assert.strictEqual(world.faceMakers().size, 0);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
  );
}

for (const [title, prepare] of [
  [
    "Onshape cannot be reached",
    ({ onshape }: World) => onshape.interfere({ on: isShapeRead, lose: "answer" }),
  ],
  [
    "Onshape is limiting requests",
    ({ onshape }: World) => onshape.interfere({ on: isShapeRead, fail: limited }),
  ],
  [
    "Onshape has no model, as for a branch with only a sketch",
    ({ onshape }: World) =>
      onshape.interfere({ on: ({ path }) => path.endsWith("/gltf"), answer: { status: 404 } }),
  ],
  ["the model cannot be saved", (world: World) => world.breakModels("fail")],
  ["saving and dropping the model crash", (world: World) => world.breakModels("die")],
] as const) {
  scenario(`shape: ${title}, and the batch is ready all the same`, (world) =>
    Effect.gen(function* () {
      world.change(everyKind);
      prepare(world);
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        ...READY,
        shape: { _tag: "not-compared", reason: "no-shape" },
      });
      assert.isNull(world.shape());
      yield* world.merge;
      yield* world.landed;
      yield* world.refreshed;
      assert.strictEqual((yield* world.read)!.state._tag, "merged");
    }),
  );
}

scenario("shape: a failed check shows none, and neither does a discarded batch", (world) =>
  Effect.gen(function* () {
    world.change(remove("Sketch"));
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    assert.isNull(world.shape());
    yield* world.discard;
    world.sync();
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    assert.isNotNull(world.shape());
    yield* world.discard;
    assert.isNull(world.shape());
  }),
);

scenario("shape: starting over on a newer main drops the old one before anything else", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const first = yield* world.settled;
    onshape.edit(onshape.mainId, "Fillet to 6 mm", setValue("Fillet", "radius", "6 mm"));
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "conflicted");
    assert.isNull(world.shape(), first.batchId);
  }),
);

scenario("shape: one that could not be dropped goes when the new branch has no model", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm"));
    world.breakModels("die");
    onshape.interfere({
      on: isCreateBranch,
      before: Effect.sync(() => {
        assert.isNotNull(world.shape(), "dropping it had to fail for this to mean anything");
        world.breakModels(false);
      }),
    });
    onshape.interfere({ on: ({ path }) => path.endsWith("/gltf"), answer: { status: 404 } });
    yield* world.merge;
    assert.deepEqual((yield* world.settled).state, {
      ...READY,
      shape: { _tag: "not-compared", reason: "no-shape" },
    });
    assert.isNull(world.shape());
  }),
);

// Clicks on an old view

scenario("M7 a stale click to check what happened never merges", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.merge;
    const lost = yield* world.settled;
    // Another window finds out first, so the batch is ready again.
    yield* world.checkSeen(lost);
    const calls = onshape.calls.length;
    assert.strictEqual((yield* world.checkSeen(lost)).state._tag, "ready-to-merge");
    assert.strictEqual(onshape.calls.length, calls);
  }),
);

scenario("M7 clicks on a batch that another has replaced are refused as changed", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const old = yield* world.settled;
    yield* world.discard;
    yield* world.apply;
    yield* world.settled;
    assert.strictEqual(yield* reasonOf(world.mergeSeen(old)), "batch-changed");
    assert.strictEqual(yield* reasonOf(world.discardSeen(old)), "batch-changed");
    assert.strictEqual(yield* reasonOf(world.checkSeen(old)), "batch-changed");
  }),
);

scenario("M7 a stale Merge does not merge a branch the user never saw", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const first = yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm"));
    yield* world.merge;
    const second = yield* world.settled;
    assert.strictEqual(second.state._tag, "ready-to-merge");
    assert.notStrictEqual(second.checkedBranch, first.checkedBranch);
    assert.strictEqual(yield* reasonOf(world.mergeSeen(first)), "batch-changed");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

scenario("L5 a stale Discard does not remove what another window has made of the batch", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    onshape.interfere({ on: isUpdate, lose: "request" });
    yield* world.apply;
    const cutOff = yield* world.settled;
    yield* world.apply;
    yield* world.settled;
    assert.strictEqual(yield* reasonOf(world.discardSeen(cutOff)), "batch-changed");
    assert.isFalse(onshape.calls.some(isDeleteBranch));
  }),
);

scenario("U1 a replaced branch that stayed behind is shown, and Discard removes it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    const first = yield* world.settled;
    onshape.edit(onshape.mainId, "Boss to 6 mm", setValue("Boss", "depth", "6 mm"));
    yield* world.merge;
    yield* world.settled;
    onshape.edit(first.branchWorkspaceId!, "keeps working", setValue("Boss", "depth", "9 mm"));
    yield* world.merge;
    const merged = yield* world.landed;
    assert.strictEqual(merged.state._tag, "merged");
    yield* world.refreshed;
    const left = (yield* world.read)!;
    assert.isNull(left.branchWorkspaceId);
    assert.deepEqual(left.replacedBranchIds, [first.branchWorkspaceId!]);
    world.change(setValue("Fillet", "radius", "5 mm"));
    assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
    assert.deepEqual((yield* world.discard).replacedBranchIds, []);
    assert.strictEqual(onshape.branches().length, 0);
    assert.strictEqual((yield* world.apply).state._tag, "applying");
  }),
);

// Clicks, restarts and refusals

scenario("R13 two clicks start one batch and one merge", (world) =>
  Effect.gen(function* () {
    world.change(everyKind);
    const applies = yield* Effect.all([Effect.result(world.apply), Effect.result(world.apply)], {
      concurrency: "unbounded",
    });
    assert.strictEqual(applies.filter((one) => one._tag === "Success").length, 1);
    yield* world.settled;
    yield* Effect.all([Effect.result(world.merge), Effect.result(world.merge)], {
      concurrency: "unbounded",
    });
    yield* world.landed;
    yield* world.refreshed;
    assert.strictEqual(world.onshape.calls.filter(isMerge).length, 1);
    assert.strictEqual(world.onshape.calls.filter(isCreateBranch).length, 1);
  }),
);

// Quit after the merge is durable, before the workspace deletion reaches Onshape.
const quitDuringCleanup = Effect.fnUntraced(function* (world: World) {
  const waiting = yield* Deferred.make<void>();
  world.onshape.interfere({
    on: isDeleteBranch,
    before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
  });
  world.change(setValue("Fillet", "radius", "4 mm"));
  yield* world.apply;
  yield* world.settled;
  yield* world.merge;
  yield* Deferred.await(waiting).pipe(Effect.timeout("3 seconds"));
  assert.strictEqual((yield* world.read)?.state._tag, "merged");
  return world.onshape.branches()[0]!;
});

const owner = { _tag: "signed-in", name: "Owner", accountId } as const;
scenario("restart adoption: the assembly list failed after a live merge", (world) =>
  Effect.gen(function* () {
    const seen = yield* Deferred.make<void>();
    const robot: CadAssemblyStatus = {
      name: "Robot",
      url: "",
      ref: { ...world.draft().manifest!.source, elementId: OnshapeElementId.make("b".repeat(24)) },
      syncedAt: "2026-12-23T00:00:00.000Z",
      revision: 1,
      robot: null,
      isLoading: false,
      isDrawingBroken: false,
      shapes: ["ready"],
      stoppedBy: null,
      isOlderThanPart: true,
    };
    world.robotStatus(Stream.make(robot).pipe(Stream.tap(() => Deferred.succeed(seen, undefined))));
    world.change(withRadius);
    yield* applyAndMerge(world);
    yield* Deferred.await(seen).pipe(Effect.timeout("3 seconds"));
    yield* turnsForWeaver(world);
    assert.lengthOf(world.onshape.branches(), 0);
    assert.notStrictEqual(world.draft().manifest?.source.microversionId, robot.ref.microversionId);
    world.robotStatus(Stream.make(null));
    world.onRestart(Stream.make(owner));
    yield* world.restart;
    yield* turnsForWeaver(world);
    assert.strictEqual(world.resumed(), 1);
    assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
  }),
);

for (const slow of [false, true]) {
  scenario(
    `restart adoption: ${slow ? "another send during the download" : "rate limit then restart"}`,
    (world) =>
      Effect.gen(function* () {
        yield* quitDuringCleanup(world);
        const seen = yield* Deferred.make<void>();
        const status: CadAssemblyStatus = {
          name: "Robot",
          url: "",
          ref: {
            ...world.draft().manifest!.source,
            elementId: OnshapeElementId.make("b".repeat(24)),
          },
          syncedAt: "2026-12-23T00:00:00.000Z",
          revision: 1,
          robot: null,
          isLoading: slow,
          isDrawingBroken: false,
          shapes: ["waiting"],
          stoppedBy: slow ? null : new OnshapeBlockedError({ reason: "limited" }),
        };
        world.robotStatus(
          Stream.make(status).pipe(
            Stream.tap(() => Deferred.succeed(seen, undefined)),
            Stream.concat(Stream.never),
          ),
        );
        world.onRestart(Stream.make(owner));
        yield* world.restart;
        yield* Deferred.await(seen).pipe(Effect.timeout("3 seconds"));
        if (slow) {
          world.change(setValue("Fillet", "radius", "7 mm"));
          yield* world.apply.pipe(Effect.timeout("3 seconds"));
          assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
          assert.isUndefined((yield* world.read)?.finishing);
        } else {
          yield* world.latest.pipe(
            Stream.filter((batch) => batch?.branchWorkspaceId === null && !batch.finishing),
            Stream.runHead,
            Effect.timeout("3 seconds"),
          );
          assert.strictEqual(world.resumed(), 1);
          world.robotStatus(Stream.make(null));
          yield* world.restart;
          yield* turnsForWeaver(world);
          assert.strictEqual(world.resumed(), 2);
        }
        assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
      }),
  );
}

for (const interruption of ["before import", "new edit", "unreadable", "new main"] as const) {
  scenario(`restart adoption: ${interruption}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const waiting = yield* Deferred.make<void>();
      world.pauseImport(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)));
      world.change(withRadius);
      yield* applyAndSettle(world);
      yield* world.merge;
      yield* Deferred.await(waiting).pipe(Effect.timeout("3 seconds"));
      if (interruption === "new edit") world.change(setValue("Fillet", "radius", "9 mm"));
      if (interruption === "unreadable") world.breakWorkingFile();
      if (interruption === "new main") onshape.edit(onshape.mainId, "new change", everyKind);
      const before = world.draft();
      world.pauseImport(Effect.void);
      world.onRestart(Stream.make(owner));
      yield* world.restart;
      if (interruption !== "new main") {
        yield* world.latest.pipe(
          Stream.filter((batch) => batch?.branchWorkspaceId === null && !batch.finishing),
          Stream.runHead,
          Effect.timeout("3 seconds"),
        );
      }
      yield* turnsForWeaver(world);
      if (interruption === "before import") {
        assert.strictEqual(
          world.draft().manifest?.source.microversionId,
          onshape.main().microversion,
        );
        assert.deepEqual(world.draft().baseFeatures, onshape.readMain());
      } else assert.deepEqual(world.draft(), before);
      assert.lengthOf(onshape.calls.filter(isMerge), 1);
      assert.lengthOf(onshape.branches(), interruption === "new main" ? 1 : 0);
    }),
  );
}

scenario(
  "restart cleanup: only the owner can finish deleting a merged branch, without opening the chat",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const own = yield* quitDuringCleanup(world);
      const other = onshape.addWorkspace(own.name);
      const session = yield* SubscriptionRef.make<OnshapeSession>({ _tag: "signed-out" });
      world.onRestart(SubscriptionRef.changes(session));
      const before = onshape.calls.length;
      yield* world.restart;
      yield* SubscriptionRef.set(session, {
        ...owner,
        accountId: OnshapeUserId.make("7".repeat(24)),
      });
      yield* turnsForWeaver(world);
      assert.lengthOf(onshape.calls, before);
      const deleted = yield* Deferred.make<void>();
      onshape.interfere({
        on: isDeleteBranch,
        after: Effect.asVoid(Deferred.succeed(deleted, undefined)),
      });
      yield* SubscriptionRef.set(session, owner);
      yield* Deferred.await(deleted).pipe(Effect.timeout("3 seconds"));
      yield* world.latest.pipe(
        Stream.filter((batch) => batch?.branchWorkspaceId === null && !batch.finishing),
        Stream.runHead,
        Effect.timeout("3 seconds"),
      );
      assert.isUndefined(onshape.workspace(own.id));
      assert.isDefined(onshape.workspace(other.id));
      assert.deepEqual(
        onshape.calls.slice(before).map(({ method }) => method),
        ["GET", "GET", "DELETE"],
      );
      assert.include(onshape.calls[before]!.path, onshape.mainId);
      assert.include(onshape.calls[before + 1]!.path, own.id);
      yield* world.restart;
      assert.isNull((yield* world.read)?.branchWorkspaceId);
      yield* turnsForWeaver(world);
      assert.lengthOf(onshape.calls, before + 3);
    }),
);

scenario("restart cleanup: a later edit on the merged branch stays for the user", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const own = yield* quitDuringCleanup(world);
    onshape.edit(own.id, "changes the fillet", setValue("Fillet", "radius", "5 mm"));
    const before = onshape.calls.length;
    world.onRestart(Stream.make(owner));
    const checked = yield* Deferred.make<void>();
    onshape.interfere({
      on: isVersionRead,
      after: Effect.asVoid(Deferred.succeed(checked, undefined)),
    });
    yield* world.restart;
    yield* Deferred.await(checked).pipe(Effect.timeout("3 seconds"));
    yield* turnsForWeaver(world);
    assert.deepEqual(
      onshape.calls.slice(before).map(({ method }) => method),
      ["GET", "GET"],
    );
    assert.strictEqual((yield* world.read)?.branchWorkspaceId, own.id);
    assert.isDefined(onshape.workspace(own.id));
  }),
);

scenario("restart cleanup: Main was restored while Weaver was closed", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const original = onshape.readMain();
    const own = yield* quitDuringCleanup(world);
    const before = onshape.calls.length;
    world.onRestart(Stream.make(owner));
    yield* world.rewriteSaved((text) => {
      onshape.edit(onshape.mainId, "restores the old part", () => original);
      return text;
    });
    yield* turnsForWeaver(world);
    assert.lengthOf(onshape.calls, before + 1);
    assert.include(onshape.calls[before]!.path, onshape.mainId);
    assert.isDefined(onshape.workspace(own.id));
  }),
);

scenario("restart cleanup: the checked merge did not show the whole draft in Main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const features = onshape.readMain();
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* applyAndSettle(world);
    onshape.interfere({
      on: (call) => isListRead(call) && call.path.includes(onshape.mainId),
      answer: () => ({
        status: 200,
        body: {
          features,
          featureStates: Object.fromEntries(
            features.map(({ featureId }) => [featureId, { featureStatus: "OK" }]),
          ),
          rollbackIndex: features.length,
          isComplete: true,
          sourceMicroversion: onshape.main().microversion,
        },
      }),
    });
    yield* world.merge;
    const { state } = yield* world.landed;
    assert.isTrue(state._tag === "merged" && !state.unchecked);
    yield* turnsForWeaver(world);
    assert.lengthOf(onshape.branches(), 1);
    const before = onshape.calls.length;
    world.onRestart(Stream.make(owner));
    yield* world.restart;
    yield* turnsForWeaver(world);
    assert.lengthOf(onshape.calls, before);
    assert.lengthOf(onshape.branches(), 1);
  }),
);

for (const reason of ["unchecked", "merged-unverified", "other API", "missing receipt"] as const) {
  scenario(`restart cleanup: skip a merge with insufficient proof (${reason})`, (world) =>
    Effect.gen(function* () {
      const own = yield* quitDuringCleanup(world);
      const before = world.onshape.calls.length;
      world.onRestart(Stream.make(owner));
      if (reason === "other API") yield* world.updateApp;
      else
        yield* world.rewriteSaved((text) =>
          reason === "unchecked"
            ? text.replace('"unchecked":false', '"unchecked":true')
            : reason === "missing receipt"
              ? text.replace(/"mergedAs":"[^"]+",?/, "").replace(/,}$/, "}")
              : text.replace('"_tag":"merged"', '"_tag":"merged-unverified"'),
        );
      assert.strictEqual((yield* world.read)?.branchWorkspaceId, own.id);
      yield* turnsForWeaver(world);
      assert.lengthOf(world.onshape.calls, before);
    }),
  );
}

scenario("M7 a restart with a checked batch calls nothing by itself", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    yield* world.apply;
    yield* world.settled;
    const calls = world.onshape.calls.length;
    world.onRestart(Stream.make(owner));
    yield* world.restart;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    yield* turnsForWeaver(world);
    assert.strictEqual(world.onshape.calls.length, calls);
  }),
);

scenario(
  "L8 a saved batch that cannot be read stops the thread instead of starting over",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.apply;
      yield* world.settled;
      const calls = world.onshape.calls.length;
      NodeFS.writeFileSync(world.file, '{"formatVersion":1');
      yield* world.restart;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(world.apply)));
      assert.strictEqual(world.onshape.calls.length, calls);
      assert.strictEqual(NodeFS.readFileSync(world.file, "utf8"), '{"formatVersion":1');
    }),
);

scenario("M9 a block stops every call until the user acts, then Apply goes on there", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(everyKind);
    onshape.interfere({
      on: isDeleteFeature,
      fail: new OnshapeBlockedError({ reason: "limited" }),
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    assert.isTrue(isDeleteFeature(onshape.calls.at(-1)!), "called again after being told to stop");
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.strictEqual(onshape.calls.filter(isCreateBranch).length, 1);
  }),
);

scenario("M9 an answer from another API version stops the batch", (world) =>
  Effect.gen(function* () {
    world.change(setValue("Fillet", "radius", "4 mm"));
    world.onshape.interfere({
      on: (call) => call.path.endsWith("/workspaces"),
      answer: { status: 200, headers: { "x-api-version": "v18" }, body: [] },
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "failed");
    assert.isFalse(world.onshape.calls.some(isUpdate));
  }),
);

// An agent's hole, as real Onshape stored it: a variable in the middle, a sketch that dimensions the
// hole's point from the bore, and the hole. Both of the sketch's references lost their query.

const partBefore = recordedHole.start.map((one) => decodeFeature(one));
const agentHole: Change = (features) =>
  recordedHole.operations.reduce(
    (now, { afterFeatureId, feature: added }) =>
      addAfter(afterFeatureId, decodeFeature(added))(now),
    features,
  );
/** The stand-in does not know every kind of geometry in the recorded part. */
const everythingRebuilds = (onshape: World["onshape"]) =>
  [...recordedHole.start, ...recordedHole.added].forEach(({ name }) =>
    onshape.forceState(name, "OK"),
  );
const changeFeature =
  (name: string, from: string | RegExp, to: string): Change =>
  (features) =>
    features.map((one) => {
      if (one.name !== name) return one;
      const before = JSON.stringify(one);
      const after = before.replace(from, to);
      assert.notStrictEqual(after, before, "the recording does not have this");
      return decodeFeature(JSON.parse(after));
    });
const sizesOf = (features: ReadonlyArray<OnshapeFeature>) =>
  ["25 mm", "30 mm"].filter((size) => JSON.stringify(features).includes(`"${size}"`));

const boreQuery =
  'qBodyType(qCreatedBy(makeId("FO5J1NMFuyJMHAK_1"), EntityType.VERTEX), BodyType.POINT)';
/** Onshape stores the three features as it really did, with the stand-in's ids, apart from `change`. */
const storeRecorded = (onshape: World["onshape"], change: Change = (same) => same) => {
  for (const recorded of recordedHole.added) {
    onshape.storeAs(recorded.name, (usual, earlier) => {
      const json = recordedHole.added.reduce((text, { featureId, name }) => {
        const twin = [usual, ...earlier].find((one) => one.name === name);
        return twin === undefined ? text : text.replaceAll(featureId, twin.featureId);
      }, JSON.stringify(recorded));
      return change([decodeFeature(JSON.parse(json))])[0]!;
    });
  }
};
/** Right after the last write, before Weaver reads the branch. */
const afterTheHole = (onshape: World["onshape"], act: (branch: OnshapeWorkspaceId) => void) =>
  onshape.interfere({
    on: (call) => isAdd(call) && JSON.stringify(call).includes('"Side hole"'),
    after: Effect.sync(() => onshape.branches().forEach(({ id }) => act(id))),
  });

scenario(
  "U1 an agent's hole passes the check as real Onshape stored it",
  (world) =>
    Effect.gen(function* () {
      world.change(agentHole);
      storeRecorded(world.onshape);
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, READY);
    }),
  partBefore,
  everythingRebuilds,
);

const constraint = "constraints.alignBore.parameters.externalSecond.queries.0";
const realDifferences: ReadonlyArray<{
  readonly title: string;
  readonly change: Change;
  /** Where Onshape's answer differs from what was sent. Without it only a person can cause this. */
  readonly stored?: readonly [name: string, field: string];
  /** Where the branch differs from the answer. Null where a whole feature is out of place. */
  readonly changed: readonly [name: string, field: string | null];
}> = [
  {
    title: "a constraint's reference has no geometry",
    change: changeFeature("Side hole point", '"deterministicIds":["IR"]', '"deterministicIds":[]'),
    changed: ["Side hole point", "constraints"],
  },
  {
    title: "a constraint's reference came back with another query",
    change: changeFeature(
      "Side hole point",
      '"queryString":"","queryStatement":null,"deterministicIds":["IR"]',
      '"queryString":"query=qNothing();","queryStatement":null,"deterministicIds":["IR"]',
    ),
    stored: ["Side hole point", `${constraint}.queryString`],
    changed: ["Side hole point", "constraints"],
  },
  {
    title: "a query is gone outside a constraint",
    change: changeFeature(
      "Side hole point",
      /"queryString":"query=(?:[^"\\]|\\.)+"/,
      '"queryString":""',
    ),
    stored: ["Side hole point", "parameters.sketchPlane.queries.0.queryString"],
    changed: ["Side hole point", "parameters.sketchPlane"],
  },
  {
    title: "a pick is there twice",
    change: changeFeature("Side hole point", /"queries":\[(\{[^{}]*\})\]/, '"queries":[$1,$1]'),
    stored: ["Side hole point", "constraints.alignBore.parameters.externalSecond.queries"],
    changed: ["Side hole point", "constraints"],
  },
  {
    title: "a dimension has another value",
    change: changeFeature("Side hole point", '"25 mm"', '"20 mm"'),
    stored: ["Side hole point", "constraints.boreOffset.parameters.length.expression"],
    changed: ["Side hole point", "constraints"],
  },
  {
    title: "a choice has another value",
    change: changeFeature("Side hole", '"THROUGH"', '"BLIND"'),
    stored: ["Side hole", "parameters.endStyleV2.value"],
    changed: ["Side hole", "parameters.endStyleV2"],
  },
  {
    title: "an input is missing",
    change: (features) =>
      features.map((one) =>
        one.name === "Side hole" && Array.isArray(one.parameters)
          ? { ...one, parameters: one.parameters.slice(0, -1) }
          : one,
      ),
    stored: ["Side hole", "parameters"],
    changed: ["Side hole", "parameters.tappedDepthV3"],
  },
  {
    title: "a feature is in another place",
    change: (features) => [...features.slice(0, -2), features.at(-1)!, features.at(-2)!],
    changed: ["Side hole point", null],
  },
  {
    title: "an untouched feature changed",
    change: changeFeature("Corner fillet", '"suppressed":false', '"suppressed":true'),
    changed: ["Corner fillet", "suppressed"],
  },
];
for (const { title, change, stored, changed } of realDifferences) {
  for (const [who, at] of [
    ["Onshape", stored],
    ["someone", changed],
  ] as const) {
    if (at === undefined) continue;
    scenario(
      `R1 the check of an agent's hole names the difference ${who} made: ${title}`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          world.change(agentHole);
          storeRecorded(onshape, who === "Onshape" ? change : undefined);
          if (who === "someone") {
            afterTheHole(onshape, (branch) => onshape.edit(branch, title, change));
          }
          yield* world.apply;
          const { state } = yield* world.settled;
          if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
          const { mismatch, reason } = state.failure;
          assert.strictEqual(reason, who === "Onshape" ? "unexpected-result" : "branch-changed");
          assert.deepEqual([mismatch?.name, mismatch?.field], [...at]);
          yield* world.restart;
          assert.deepEqual((yield* world.read)!.state, state, "a restart keeps the explanation");
        }),
      partBefore,
      everythingRebuilds,
    );
  }
}

for (const isNamed of [true, false]) {
  scenario(
    `R1 the bar is in the wrong place after an agent's hole${isNamed ? "" : ", and Onshape does not name versions"}`,
    (world) =>
      Effect.gen(function* () {
        world.change(agentHole);
        if (!isNamed) world.onshape.keepVersionsQuiet();
        afterTheHole(world.onshape, (branch) => world.onshape.setRollback(branch, 1));
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: isNamed ? "branch-changed" : "unexpected-result" },
        });
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "U1 M3 an agent's hole is merged and synced, and its sketch can be edited after main moved",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      const sketch = onshape.main().studio.features.find(({ name }) => name === "Side hole point");
      assert.notInclude(JSON.stringify(sketch?.constraints), "query=", "stored as Onshape does");
      assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");

      world.change(changeFeature("Side hole point", '"25 mm"', '"30 mm"'));
      onshape.edit(
        onshape.mainId,
        "Side hole to 6 mm",
        changeFeature("Side hole", '"5 mm"', '"6 mm"'),
      );
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      const { features } = onshape.main().studio;
      assert.deepEqual(sizesOf(features.filter(({ name }) => name === "Side hole point")), [
        "30 mm",
      ]);
      assert.include(JSON.stringify(features.find(({ name }) => name === "Side hole")), '"6 mm"');
      assert.strictEqual(onshape.branches().length, 0);
    }),
  partBefore,
  everythingRebuilds,
);

for (const lose of ["request", "answer"] as const) {
  scenario(
    `R9 an agent's sketch is cut off, and its ${lose} is what got lost`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        onshape.interfere({
          on: (call) => isAdd(call) && JSON.stringify(call).includes('"Side hole point"'),
          lose,
        });
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "interrupted");
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "R15 an agent's constraint finds nothing, and Onshape says OK",
  (world) =>
    Effect.gen(function* () {
      world.change(agentHole);
      world.onshape.removeGeometry("FO5J1NMFuyJMHAK_1");
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "rebuild-failed") return assert.fail();
      const [problem] = state.failure.problems;
      assert.strictEqual(problem?.name, "Side hole point");
      assert.strictEqual(problem?.parameterId, "externalSecond");
    }),
  partBefore,
  everythingRebuilds,
);

/** Rewrites the first reference among the recorded sketch's constraints, as an agent does: by query. */
const pointAt = (query: string) =>
  changeFeature(
    "Side hole point",
    '"queryString":""',
    `"queryString":${JSON.stringify(`query=${query};`)}`,
  );
const originQuery = 'qCreatedBy(makeId("Origin"), EntityType.VERTEX)';

/** New node ids and nothing else. */
const saveAgain = changeFeature("Side hole point", /"nodeId":"M/g, '"nodeId":"N');
const isSketchUpdate = (call: OnshapeCall) =>
  isUpdate(call) && JSON.stringify(call).includes('"Side hole point"');
const sketchInMain = ({ onshape }: World) =>
  JSON.stringify(onshape.main().studio.features.find(({ name }) => name === "Side hole point"));

const ignoredReason = "Onshape may not have taken this change.";
const maybeIgnored = [["Side hole point", "WARNING", ignoredReason]];
const attachedElsewhere = "What it is attached to may have changed.";
const warningsOf = (state: CadBatchState) =>
  state._tag === "ready-to-merge"
    ? state.problems.map(({ name, status, reason }) => [name, status, reason])
    : assert.fail(describeState(state));

const repointed: ReadonlyArray<
  readonly [where: string, query: string, warnings: Array<Array<string>>]
> = [
  ["elsewhere", originQuery, []],
  // Onshape finds the same point again. Whether it took the change cannot be seen.
  ["at the same point", boreQuery, maybeIgnored],
];
for (const [where, query, warnings] of repointed) {
  scenario(
    `DR U1 an agent points an existing constraint ${where}, and it is merged`,
    (world) =>
      Effect.gen(function* () {
        world.change(agentHole);
        yield* applyAndMerge(world);
        world.change(pointAt(query));
        yield* world.apply;
        assert.deepEqual(warningsOf((yield* world.settled).state), warnings);
        yield* world.merge;
        assert.strictEqual((yield* world.landed).state._tag, "merged");
        assert.include(sketchInMain(world), `Jquery${query.replaceAll(/\W/g, "")}`);
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "U1 a new constraint in an existing sketch costs one extra feature list",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      const dimension = recordedHole.operations
        .flatMap(({ feature: one }) => one.constraints ?? [])
        .find(({ entityId }) => entityId === "boreOffset");
      const copy = JSON.stringify(dimension).replace('"boreOffset"', '"another"');
      world.change(changeFeature("Side hole point", '"constraints":[', `"constraints":[${copy},`));
      const before = onshape.calls.filter(isListRead).length;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.include(sketchInMain(world), '"another"');
      assert.strictEqual(onshape.calls.filter(isListRead).length - before, 3);
    }),
  partBefore,
  everythingRebuilds,
);

scenario(
  "R15 an agent points an existing constraint at nothing, and Onshape says OK",
  (world) =>
    Effect.gen(function* () {
      world.change(agentHole);
      yield* applyAndMerge(world);
      world.change(pointAt(originQuery));
      world.onshape.removeGeometry("Origin");
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.include(problemsOf(state)[0], {
        ...lostPick,
        name: "Side hole point",
        parameterId: "externalSecond",
      });
    }),
  partBefore,
  everythingRebuilds,
);

for (const isHalf of [false, true]) {
  scenario(
    `DR an agent points an existing constraint elsewhere, and Onshape ignores ${isHalf ? "that and a new size" : "it"}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        world.change(pointAt(originQuery));
        if (isHalf) world.change(otherSize);
        onshape.interfere({ on: isSketchUpdate, answer: answersUnchanged(world) });
        yield* world.apply;
        const { state } = yield* world.settled;
        if (!isHalf) return assert.deepEqual(warningsOf(state), maybeIgnored);
        // Anything but the reference itself shows.
        if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
        assert.strictEqual(
          state.failure.mismatch?.field,
          "constraints.boreOffset.parameters.length.expression",
        );
      }),
    partBefore,
    everythingRebuilds,
  );
}

for (const status of ["WARNING", "ERROR"] as const) {
  scenario(
    `DR Onshape ignores the change to a sketch that already had an ${status}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        onshape.forceState("Side hole point", status);
        world.sync();
        world.change(pointAt(originQuery));
        onshape.interfere({ on: isSketchUpdate, answer: answersUnchanged(world) });
        yield* world.apply;
        const { state } = yield* world.settled;
        const reason = `${ignoredReason} It already had a problem before.`;
        assert.deepEqual(warningsOf(state), [["Side hole point", "WARNING", reason]]);
        // Else the card calls the doubt an old problem as well.
        assert.isFalse(state._tag === "ready-to-merge" && state.problems[0]?.brokenBefore);
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "DR Onshape ignores the change to a sketch, and warns about it for the first time",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      world.change(pointAt(originQuery));
      onshape.interfere({
        on: isSketchUpdate,
        answer: answersUnchanged(world),
        after: Effect.sync(() => onshape.forceState("Side hole point", "WARNING")),
      });
      yield* world.apply;
      const reason = `${ignoredReason} Onshape also warns about it, without a reason.`;
      assert.deepEqual(warningsOf((yield* world.settled).state), [
        ["Side hole point", "WARNING", reason],
      ]);
    }),
  partBefore,
  everythingRebuilds,
);

for (const [title, change, isRedirected] of [
  ["a constraint is pointed elsewhere", () => pointAt(originQuery), false],
  ["a size is changed next to references nobody touched", () => otherSize, false],
  ["someone pointed another constraint elsewhere", () => otherSize, true],
] as const) {
  scenario(
    `DR L1 main's list has no ids, and ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        world.change(change());
        const updates = onshape.calls.filter(isSketchUpdate).length;
        const rename = changeFeature("Base", '"Base"', '"Plate"');
        onshape.edit(
          onshape.mainId,
          "works on",
          isRedirected ? all(rename, redirectSecond) : rename,
        );
        onshape.answerNextListUnread();
        yield* world.apply;
        assert.deepEqual((yield* world.settled).state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "picks-unreadable" },
        });
        assert.strictEqual(onshape.calls.filter(isSketchUpdate).length, updates, "it was written");
        // The next list has them.
        yield* world.apply;
        const { state } = yield* world.settled;
        if (isRedirected) return assert.strictEqual(state._tag, "conflicted");
        assert.deepEqual(warningsOf(state), []);
      }),
    partBefore,
    everythingRebuilds,
  );
}

const pointSecond = (features: ReadonlyArray<OnshapeFeature>) =>
  changeFeature(
    "Side hole point",
    /("entityId":"boreOffset",.*?)"queryString":""/,
    `$1"queryString":${JSON.stringify(`query=${originQuery};`)}`,
  )(features);
const mayUndoTheirs =
  "Someone may have changed what this was attached to, and merging would undo that.";
for (const [title, prepare, change] of [
  [
    "what they picked is gone, and the draft changes a size",
    ({ onshape }: World) => onshape.removeGeometry("JX", { inMain: true }),
    () => otherSize,
  ],
  [
    "the synced copy has no ids, and the draft points it elsewhere too",
    (world: World) => world.forgetIds(),
    () => pointSecond,
  ],
  [
    "main's list has no ids, and the draft deletes the sketch",
    ({ onshape }: World) => onshape.answerNextListUnread(),
    () => (features: ReadonlyArray<OnshapeFeature>) => deleteSketch(features),
  ],
] as const) {
  scenario(
    `DR L1 someone pointed a constraint elsewhere, ${title}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        prepare(world);
        world.change(change());
        onshape.edit(onshape.mainId, "points it at another vertex", redirectSecond);
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.deepInclude(warningsOf(state), ["Side hole point", "WARNING", mayUndoTheirs]);
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "DR the synced copy has no ids, and the draft changes a size next to references nobody touched",
  (world) =>
    Effect.gen(function* () {
      world.change(agentHole);
      yield* applyAndMerge(world);
      world.forgetIds();
      world.change(otherSize);
      yield* world.apply;
      assert.deepEqual(warningsOf((yield* world.settled).state), []);
    }),
  partBefore,
  everythingRebuilds,
);

scenario(
  "SV L7 an older version sent part of a batch from a list without ids, which this one does not accept",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      // First in the list, so that it lands before the sketch is written.
      const later = variable("later", "later", "1 mm");
      world.change(all((features) => [later, ...features], otherSize));
      onshape.interfere({
        on: isSketchUpdate,
        fail: new OnshapeBlockedError({ reason: "limited" }),
      });
      yield* world.apply;
      yield* world.settled;
      // As that version saved it.
      const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
      const start = JSON.stringify(saved.start).replaceAll(
        /"deterministicIds":\[[^\]]*\]/g,
        '"deterministicIds":[]',
      );
      NodeFS.writeFileSync(world.file, JSON.stringify({ ...saved, start: JSON.parse(start) }));
      yield* world.restart;
      yield* world.apply;
      yield* world.settled;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      const names = onshape.main().studio.features.map(({ name }) => name);
      assert.strictEqual(names.filter((name) => name === "#later").length, 1);
    }),
  partBefore,
  everythingRebuilds,
);

for (const isStored of [true, false]) {
  scenario(
    `DR an agent leaves out the id of a constraint, and Onshape ${isStored ? "stores it" : "ignores that"}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        const query = JSON.stringify(`query=${originQuery};`);
        world.change(
          changeFeature(
            "Side hole point",
            /"entityId":"boreOffset",(.*?)"queryString":""/,
            `$1"queryString":${query}`,
          ),
        );
        if (!isStored) onshape.interfere({ on: isSketchUpdate, answer: answersUnchanged(world) });
        yield* world.apply;
        assert.deepEqual(warningsOf((yield* world.settled).state), isStored ? [] : maybeIgnored);
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "DR a reference is changed by its ids along with a size, and Onshape takes only the size",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      const before = world.draft().workingFeatures;
      world.change(all(redirect, otherSize));
      onshape.interfere({
        on: isSketchUpdate,
        answer: updateAnswer(otherSize(before)),
        before: Effect.sync(() =>
          onshape
            .branches()
            .forEach(({ id }) => onshape.edit(id, "(Onshape stores the size)", otherSize)),
        ),
      });
      yield* world.apply;
      assert.deepEqual(warningsOf((yield* world.settled).state), maybeIgnored);
    }),
  partBefore,
  everythingRebuilds,
);

/** Projects this geometry as well into the sketch `projecting` makes. */
const projectAlso =
  (id: string): Change =>
  (features) =>
    features.map((one) => {
      if (one.featureId !== "Drawn") return one;
      const added = `{"nodeId":"N${id}","queryString":"","deterministicIds":["${id}"]}`;
      return decodeFeature(
        JSON.parse(JSON.stringify(one).replace('"queries":[', `"queries":[${added},`)),
      );
    });
const sketchOf =
  (id: string): Change =>
  (features) =>
    features.map((one) => (one.featureId === "Drawn" ? projecting([id]) : one));
const theirSketch = sketchOf("JTHEIRS");

scenario(
  "DR L1 two syncs without ids did not see that someone pointed a sketch elsewhere, and the draft deletes it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      onshape.edit(onshape.mainId, "points it elsewhere", theirSketch);
      world.syncKeepingIds();
      world.change(remove("Drawn"));
      yield* world.apply;
      const [warning] = warningsOf((yield* world.settled).state);
      assert.strictEqual(warning?.[2], mayUndoTheirs);
    }),
  [...plate, projecting(["JLIVE"])],
);

for (const act of ["points it elsewhere too", "deletes it"] as const)
  scenario(
    `DR L1 N1 N6 a sync learned someone else's reference only after the draft ${act}, and it can be merged`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.forgetIds();
        world.change(act === "deletes it" ? remove("Drawn") : sketchOf("JMINE"));
        onshape.edit(onshape.mainId, "points it elsewhere", theirSketch);
        world.syncLate("Drawn");
        yield* world.apply;
        const [warning] = warningsOf((yield* world.settled).state);
        assert.deepEqual(warning, [warning?.[0], "WARNING", mayUndoTheirs]);
        yield* world.merge;
        yield* world.landed;
        assert.strictEqual((yield* world.read)!.state._tag, "merged");
      }),
    [...plate, projecting(["JLIVE"])],
  );

scenario(
  "DR N3 a sketch with a dead reference beside a live one that was known all along gives no warning",
  (world) =>
    Effect.gen(function* () {
      const replaced =
        (from: string, to: string): Change =>
        (features) =>
          features.map((one) =>
            one.featureId === "Drawn"
              ? decodeFeature(JSON.parse(JSON.stringify(one).replace(from, to)))
              : one,
          );
      const { onshape } = world;
      onshape.edit(onshape.mainId, "loses what one was on", replaced('["JGONE"]', "[]"));
      world.sync();
      world.change(replaced("JLIVE", "JMINE"));
      world.syncLate("Drawn");
      yield* world.apply;
      assert.deepEqual(warningsOf((yield* world.settled).state), []);
    }),
  [...plate, projecting(["JGONE", "JLIVE"])],
);

scenario(
  "DR N4 a sync learned someone else's reference late, and the draft only renames the sketch",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      onshape.edit(onshape.mainId, "points it elsewhere", theirSketch);
      world.syncLate("Drawn");
      world.change((features) =>
        features.map((one) =>
          one.featureId === "Drawn" ? { ...projecting(["JTHEIRS"]), name: "Mine" } : one,
        ),
      );
      yield* world.apply;
      assert.deepEqual(warningsOf((yield* world.settled).state), []);
    }),
  [...plate, projecting(["JLIVE"])],
);

scenario(
  "DR L1 someone pointed the only reference elsewhere, neither list has ids, and so does the draft",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.forgetIds();
      world.change(sketchOf("JMINE"));
      onshape.edit(onshape.mainId, "points it elsewhere", theirSketch);
      onshape.answerNextListUnread();
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "picks-unreadable" },
      });
      yield* world.apply;
      const [warning] = warningsOf((yield* world.settled).state);
      assert.include(warning?.[2], mayUndoTheirs);
    }),
  [...plate, projecting(["JLIVE"])],
);

scenario(
  "DR L1 a sync kept the old ids of a sketch that someone pointed at something that is gone now",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.edit(onshape.mainId, "points it elsewhere", theirSketch);
      onshape.removeGeometry("JTHEIRS", { inMain: true });
      world.syncKeepingIds();
      world.change(projectAlso("JMINE"));
      yield* world.apply;
      const [warning] = warningsOf((yield* world.settled).state);
      assert.include(warning?.[2], mayUndoTheirs);
    }),
  [...plate, projecting(["JLIVE"])],
);

const deleteSketch = (features: ReadonlyArray<OnshapeFeature>) =>
  features.filter(({ name }) => name !== "Side hole point" && name !== "Side hole");
for (const [act, change] of [
  ["deletes the sketch", () => deleteSketch],
  ["points the same one elsewhere", () => pointSecond],
] as const) {
  scenario(
    `DR L1 someone pointed a constraint elsewhere, neither list has ids, and the draft ${act}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        world.forgetIds();
        world.change(change());
        onshape.edit(onshape.mainId, "points it at another vertex", redirectSecond);
        onshape.answerNextListUnread();
        yield* world.apply;
        const first = yield* world.settled;
        if (act !== "deletes the sketch") {
          assert.deepEqual(first.state, {
            _tag: "failed",
            failure: { _tag: "stopped", reason: "picks-unreadable" },
          });
          yield* world.apply;
        }
        const { state } = yield* world.settled;
        assert.deepInclude(warningsOf(state), ["Side hole point", "WARNING", mayUndoTheirs]);
      }),
    partBefore,
    everythingRebuilds,
  );
}

for (const [act, change, warns] of [
  // Its old ids may be older than the reference that died.
  ["changes a size in the sketch", () => otherSize, true],
  ["deletes the sketch", () => deleteSketch, true],
  ["changes another feature", () => changeFeature("#width", '"80 mm"', '"90 mm"'), false],
] as const) {
  scenario(
    `DR a reference has been dead since before the sync, and the draft ${act}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        // The synced copy still has the ids it once had.
        const dead = /"deterministicIds":\["(Jquery\w+)"\]/.exec(sketchInMain(world))![1]!;
        onshape.removeGeometry(dead, { inMain: true });
        world.change(change());
        yield* world.apply;
        assert.deepEqual(
          warningsOf((yield* world.settled).state),
          warns ? [["Side hole point", "WARNING", mayUndoTheirs]] : [],
        );
      }),
    partBefore,
    everythingRebuilds,
  );
}

for (const isUnread of [false, true]) {
  scenario(
    `DR someone points a constraint elsewhere in a sketch the draft leaves alone${isUnread ? ", and the list has no ids" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(agentHole);
        yield* applyAndMerge(world);
        world.change(changeFeature("#width", '"80 mm"', '"90 mm"'));
        // Otherwise the version alone tells, and nothing is merged.
        onshape.keepVersionsQuiet();
        onshape.interfere({
          on: isUpdate,
          after: Effect.sync(() => {
            onshape
              .branches()
              .forEach(({ id }) => onshape.edit(id, "points it at another vertex", redirect));
            if (isUnread) onshape.answerNextListUnread();
          }),
        });
        yield* world.apply;
        assert.deepEqual(
          warningsOf((yield* world.settled).state),
          isUnread ? [] : [["Side hole point", "WARNING", attachedElsewhere]],
        );
      }),
    partBefore,
    everythingRebuilds,
  );
}

scenario(
  "M4 someone edits the branch before its first list arrives",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      world.change(otherSize);
      // Main has moved since the sync, so the branch has to be read first.
      onshape.edit(onshape.mainId, "renames the plate", changeFeature("Base", '"Base"', '"Plate"'));
      onshape.interfere({ on: isListRead, lose: "request" });
      yield* world.apply;
      const { branchWorkspaceId } = yield* world.settled;
      onshape.edit(
        branchWorkspaceId!,
        "Side hole to 6 mm",
        changeFeature("Side hole", '"5 mm"', '"6 mm"'),
      );
      yield* world.apply;
      assert.deepEqual((yield* world.settled).state, {
        _tag: "failed",
        failure: { _tag: "stopped", reason: "branch-changed" },
      });
    }),
  partBefore,
  everythingRebuilds,
);

/** Someone picks another vertex for the sketch's first constraint, which Onshape stores by id. */
const redirect = all(
  saveAgain,
  changeFeature(
    "Side hole point",
    /"deterministicIds":\["Jquery\w+"\]/,
    '"deterministicIds":["JX"]',
  ),
);
const isSketchAdd = (call: OnshapeCall) =>
  isAdd(call) && JSON.stringify(call).includes('"name":"Side hole point"');

/** The same for its second constraint, which the draft leaves alone. */
const redirectSecond = all(
  saveAgain,
  changeFeature(
    "Side hole point",
    /"deterministicIds":\["JqueryqBody\w+"\](?!.*"deterministicIds":\["JqueryqBody)/,
    '"deterministicIds":["JX"]',
  ),
);
const otherSize = changeFeature("Side hole point", '"25 mm"', '"30 mm"');

scenario(
  "L1 M4 a sketch is refused before it is sent, someone edits it, and the user tries again",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(agentHole);
      yield* applyAndMerge(world);
      world.change(all(changeFeature("#width", '"80 mm"', '"90 mm"'), otherSize));
      onshape.interfere({
        on: isSketchUpdate,
        fail: new OnshapeBlockedError({ reason: "limited" }),
      });
      yield* world.apply;
      const first = (yield* world.settled).branchWorkspaceId!;
      onshape.edit(first, "points it at another vertex", redirectSecond);
      const theirs = onshape.workspace(first)!.microversion;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.notInclude(sketchInMain(world), '"JX"');
      assert.include(sketchInMain(world), '"30 mm"');
      assert.strictEqual(onshape.workspace(first)?.microversion, theirs, "it was overwritten");
    }),
  partBefore,
  everythingRebuilds,
);

scenario(
  "M4 someone fills in an empty reference of an edited sketch right before the check",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Drawn", "size", "9 mm"));
      onshape.interfere({
        on: isUpdate,
        after: Effect.sync(() =>
          onshape
            .branches()
            .forEach(({ id }) =>
              onshape.edit(
                id,
                "picks an edge",
                changeFeature("On a face", '"deterministicIds":[]', '"deterministicIds":["JX"]'),
              ),
            ),
        ),
      });
      yield* world.apply;
      const { state } = yield* world.settled;
      if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
      assert.strictEqual(state.failure.reason, "branch-changed");
      assert.strictEqual(state.failure.mismatch?.field, "parameters.projected");
    }),
  [
    ...plate,
    feature("Drawn", "newSketch", "On a face", [
      { parameterId: "projected", queries: [{ queryString: "", deterministicIds: [] }] },
      quantity("size", "5 mm"),
    ]),
  ],
);

for (const isNew of [true, false]) {
  const what = isNew ? "a new sketch's constraint" : "a constraint pointed elsewhere";
  const isWrite = isNew ? isSketchAdd : isSketchUpdate;
  const prepare = Effect.fn(function* (world: World) {
    world.change(agentHole);
    if (isNew) return;
    yield* applyAndMerge(world);
    world.change(pointAt(originQuery));
  });
  /** Every step is answered, and the list that the check needs is lost. */
  const loseTheCheck = Effect.fn(function* (world: World) {
    yield* prepare(world);
    const { onshape } = world;
    onshape.interfere({
      on: isWrite,
      after: Effect.sync(() => onshape.interfere({ on: isListRead, lose: "request" })),
    });
    yield* world.apply;
    const { state, branchWorkspaceId } = yield* world.settled;
    assert.deepEqual(state, { _tag: "interrupted", during: "applying" });
    return branchWorkspaceId!;
  });
  const assertRefused = (state: CadBatchState) => {
    if (state._tag !== "failed" || state.failure._tag !== "stopped") return assert.fail();
    assert.strictEqual(state.failure.reason, "branch-changed");
    assert.deepEqual(
      [state.failure.mismatch?.name, state.failure.mismatch?.field],
      ["Side hole point", "constraints"],
    );
  };

  for (const [which, change] of [
    ["", redirect],
    ["'s neighbor", redirectSecond],
  ] as const) {
    scenario(
      `M4 ${what}${which} is redirected on the branch after the check is cut off`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          const branch = yield* loseTheCheck(world);
          onshape.edit(branch, "points it at another vertex", change);
          // Even an Onshape that ignores a write must not get the redirect approved.
          onshape.interfere({
            on: isSketchUpdate,
            answer: {
              status: 200,
              get body() {
                return { features: onshape.workspace(branch)!.studio.features };
              },
            },
          });
          const writes = onshape.calls.filter(isWrite).length;
          yield* world.apply;
          assertRefused((yield* world.settled).state);
          assert.strictEqual(onshape.calls.filter(isWrite).length, writes, "wrote it again");
          assert.isFalse(onshape.calls.some((call) => isSketchUpdate(call) && isNew));
        }),
      partBefore,
      everythingRebuilds,
    );

    scenario(
      `M4 ${what}${which} is redirected on the branch right before the check`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          yield* prepare(world);
          const edit = Effect.sync(() =>
            onshape
              .branches()
              .forEach(({ id }) => onshape.edit(id, "points it at another vertex", change)),
          );
          onshape.interfere({
            on: isWrite,
            after: Effect.sync(() => onshape.interfere({ on: isListRead, before: edit })),
          });
          yield* world.apply;
          assertRefused((yield* world.settled).state);
        }),
      partBefore,
      everythingRebuilds,
    );
  }

  scenario(
    `L1 M4 ${what} is checked again while someone changes a size beside it`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const branch = yield* loseTheCheck(world);
        onshape.interfere({
          on: isListRead,
          after: Effect.sync(() => onshape.edit(branch, "25 to 30 mm", otherSize)),
        });
        yield* world.apply;
        yield* world.settled;
        yield* world.merge;
        const { state } = yield* world.settled;
        assert.deepEqual(state, {
          _tag: "failed",
          failure: { _tag: "stopped", reason: "branch-changed" },
        });
        const { features } = onshape.workspace(branch)!.studio;
        const sketch = features.filter(({ name }) => name === "Side hole point");
        assert.deepEqual(sizesOf(sketch), ["30 mm"], "their edit was overwritten");
      }),
    partBefore,
    everythingRebuilds,
  );

  scenario(
    `U1 ${what} goes on to the check when only the check was cut off`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        yield* loseTheCheck(world);
        const calls = onshape.calls.length;
        yield* world.apply;
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
        const writes = onshape.calls
          .slice(calls)
          .filter((call) => call.method !== "GET" && !isAskWhy(call));
        assert.deepEqual(writes, []);
        yield* world.merge;
        assert.strictEqual((yield* world.landed).state._tag, "merged");
      }),
    partBefore,
    everythingRebuilds,
  );

  scenario(
    `L1 R10 the answer about ${what} is lost, and someone works on that branch`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        yield* prepare(world);
        onshape.interfere({ on: isWrite, lose: "answer" });
        yield* world.apply;
        const first = (yield* world.settled).branchWorkspaceId!;
        onshape.edit(first, "points it at another vertex", redirect);
        yield* world.apply;
        const again = yield* world.settled;
        assert.strictEqual(again.state._tag, "ready-to-merge");
        assert.notStrictEqual(again.branchWorkspaceId, first);
        assert.deepEqual(again.replacedBranchIds, [first], "the user is told of the old branch");
        yield* world.merge;
        assert.strictEqual((yield* world.landed).state._tag, "merged");
        yield* world.refreshed;
        assert.notInclude(sketchInMain(world), '"JX"');
        assert.deepEqual(
          onshape.branches().map(({ id }) => id),
          [first],
          "their work was deleted",
        );
        yield* world.discard;
        assert.strictEqual(onshape.branches().length, 0);
      }),
    partBefore,
    everythingRebuilds,
  );

  scenario(
    `U1 ${what} is only saved again on the branch`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        yield* prepare(world);
        // Otherwise the version alone tells, and nobody knows that nothing is different.
        onshape.keepVersionsQuiet();
        const save = Effect.sync(() =>
          onshape.branches().forEach(({ id }) => onshape.edit(id, "saves it again", saveAgain)),
        );
        onshape.interfere({ on: isWrite, after: save });
        assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      }),
    partBefore,
    everythingRebuilds,
  );
}

// Parts placed on the robot. The failures (B1 to B16) are in the lane's list for sending them.

const BOUGHT = { documentId: "7".repeat(24), elementId: "6".repeat(24), versionId: "8".repeat(24) };
const extrudeOf = OnshapeFeatureId.make("new-brace");
const ofDraft = { _tag: "draft", madeBy: extrudeOf, nth: 0, since: 0 } satisfies CadPlaceablePart;
const known = (
  partId: string,
  source: { documentId: string; elementId: string; versionId?: string } = {
    documentId: "d".repeat(24),
    elementId: "e".repeat(24),
  },
) =>
  ({
    _tag: "known",
    partId,
    source: {
      documentId: OnshapeDocumentId.make(source.documentId),
      elementId: OnshapeElementId.make(source.elementId),
      microversionId: OnshapeMicroversionId.make("1".repeat(24)),
      versionId: source.versionId === undefined ? null : OnshapeVersionId.make(source.versionId),
      configuration: "default",
    },
  }) satisfies CadPlaceablePart;
/** Column by column, turned a quarter about Z, so that a place read the wrong way round shows. */
const placedAt = (name: string, part: CadPlaceablePart, x: number): CadPlacedPart => ({
  placedId: CadPlacedId.make(`placed-${name}`),
  part,
  name,
  place: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, x, 0, 0, 1],
  placedBy: "agent",
});
const turnedAt = (x: number) => [0, -1, 0, x, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const copyOf = (id: string, partId: string, x: number): FakeCopy => ({
  id,
  name: `${id} <1>`,
  partId,
  transform: rowsAt(x),
});
const addBrace = addLast(extrude("new-brace", "Brace", "Sketch", "8 mm"));

/** A robot with two pieces, and the draft adds the brace. */
const placing = <E>(
  title: string,
  run: (world: World) => Effect.Effect<void, E, Scope.Scope>,
  robot: ReadonlyArray<FakeCopy> = [copyOf("Base", "Extrude/1+0", 0), copyOf("Wheel", "Boss", 0.1)],
) =>
  scenario(
    `placing: ${title}`,
    (world) =>
      Effect.gen(function* () {
        yield* run(world);
        const { onshape } = world;
        // B14
        const inserts = onshape.calls.filter(isInsert);
        assert.isFalse(inserts.some(({ path }) => path.includes(onshape.mainId)));
        // P2: whatever happened, no part of the robot is there twice.
        const inMain = world.robotInMain();
        assert.strictEqual(new Set(inMain).size, inMain.length, inMain.join(", "));
      }),
    undefined,
    (onshape) => {
      onshape.addAssembly({ name: "Robot", copies: [] });
      onshape.editRobot(onshape.mainId, ROBOT, () => robot);
    },
  );
const untouched = ["Extrude/1+0 at 0", "Boss at 100"];
const twoBraces = [placedAt("Left", ofDraft, 0.2), placedAt("Right", ofDraft, 0.3)];
const placedIn = (state: CadBatchState) => {
  if (state._tag !== "ready-to-merge") assert.fail(describeState(state));
  return state.placed;
};
/** Onshape's own id for the brace on the branch, once it is there. */
const braceIn = ({ onshape }: World) =>
  onshape.main().studio.features.find(({ name }) => name === "Brace")!.featureId;
const isReadOnBranch =
  ({ onshape }: World) =>
  (call: OnshapeCall) =>
    isAssemblyRead(call) && !call.path.includes(onshape.mainId);
const stopReason = (state: CadBatchState) =>
  state._tag === "failed" && state.failure._tag === "stopped" ? state.failure.reason : state;

placing("P10 P12 B4 B8 new parts, a copy and a bought one go in with the part they need", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addBrace);
    yield* world.place(
      ...twoBraces,
      placedAt("Spare wheel", known("Boss"), 0.4),
      placedAt("Motor", known("JHD", BOUGHT), 0.5),
    );
    yield* world.apply;
    const ready = yield* world.settled;
    // W5: only Weaver's own insert came since the parts were listed, and all of main's are still there.
    assert.isFalse(onshape.calls.some(isTabsRead));
    const nothing = { changedSinceSync: [], alsoChanged: [], maybeDifferent: [] };
    // The draft is of the Part Studio that the wheel is from, and may change it.
    const maybeDifferent = ["Spare wheel"];
    assert.deepEqual(placedIn(ready.state), { count: 4, others: 2, ...nothing, maybeDifferent });
    assert.deepEqual(world.robotInMain(), untouched);
    const own = { documentId: "d".repeat(24), elementId: "e".repeat(24) };
    const whole = { isAssembly: false, isWholePartStudio: false };
    const brace = onshape.branches()[0]!.studio.features.at(-1)!.featureId;
    const [insert, ...others] = onshape.calls.filter(isInsert);
    assert.deepEqual(others, []);
    assert.deepEqual("body" in insert! && insert.body, {
      transformGroups: [
        { instances: [{ ...own, partId: brace, ...whole }], transform: turnedAt(0.2) },
        { instances: [{ ...own, partId: brace, ...whole }], transform: turnedAt(0.3) },
        { instances: [{ ...own, partId: "Boss", ...whole }], transform: turnedAt(0.4) },
        { instances: [{ ...BOUGHT, partId: "JHD", ...whole }], transform: turnedAt(0.5) },
      ],
    });
    assert.strictEqual(world.placing.parts.length, 4);

    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    yield* world.refreshed;
    assert.deepEqual(world.robotInMain(), [
      ...untouched,
      `${braceIn(world)} at 200`,
      `${braceIn(world)} at 300`,
      "Boss at 400",
      "JHD at 500",
    ]);
    assert.deepEqual(world.placing.parts, []);
    assert.deepEqual(onshape.branches(), []);
  }),
);

placing("W13 a copy goes in while the shape is read, and the check ends only with both", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    const [asked, placed, answer] = [
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
    ];
    onshape.interfere({
      on: ({ path }) => path.endsWith("/gltf"),
      before: Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
    });
    // Nothing goes in before the shape is asked for, or this would wait for ever.
    onshape.interfere({ on: isInsert, before: Deferred.await(asked) });
    // The last thing that is read once the copy is there.
    onshape.interfere({
      on: (call) => isReadOnBranch(world)(call) && onshape.calls.some(isInsert),
      after: Effect.asVoid(Deferred.succeed(placed, undefined)),
    });
    yield* world.apply;
    yield* Deferred.await(placed);
    for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
    assert.strictEqual((yield* world.read)!.state._tag, "checking");
    assert.isNull(world.shape());
    yield* Deferred.succeed(answer, undefined);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.isNotNull(world.shape());
  }),
);

placing("W12 what somebody does on the branch while it is read stops the insert", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    onshape.interfere({
      on: isListRead,
      after: Effect.sync(() =>
        onshape.edit(onshape.branches()[0]!.id, "a teammate", setValue("Fillet", "radius", "9 mm")),
      ),
    });
    yield* world.apply;
    assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    assert.isFalse(onshape.calls.some(isInsert));
  }),
);

placing(
  "W11 a changed part goes in with a new copy, and no other assembly is read for it",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
      assert.notProperty(state, "assemblies");
      assert.isTrue(onshape.calls.some(configuration));
      assert.isFalse(onshape.calls.some(isTabsRead));
      // As main had it, after the change to the part, and after the insert.
      assert.lengthOf(onshape.calls.filter(isReadOnBranch(world)), 3);
    }),
);

placing("W5 a part that an assembly loses is named beside a new copy too", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addAssembly({
      name: "Gearbox",
      copies: [{ name: "Spacer <1>", madeBy: OnshapeFeatureId.make("Boss") }],
    });
    world.change(remove("Boss"));
    yield* world.place(placedAt("Base 2", known("Extrude/1+0"), 0.4));
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepInclude(state, { _tag: "ready-to-merge" });
    if (state._tag !== "ready-to-merge") return;
    assert.deepInclude(
      state.assemblies?.lostParts.find(({ assembly }) => assembly === "Gearbox"),
      { part: "Spacer", copies: 1 },
    );
  }),
);

placing("B13 places alone are enough to send, and without any nothing is", (world) =>
  Effect.gen(function* () {
    assert.strictEqual(yield* reasonOf(world.apply), "nothing-to-apply");
    const empty = { on: world.on, revision: world.placing.revision };
    assert.strictEqual(yield* reasonOf(world.applyWith(empty)), "nothing-to-apply");
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);

    // The next one goes in just the same.
    yield* world.place(placedAt("Spare wheel 2", known("Boss"), 0.6));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400", "Boss at 600"]);
  }),
);

placing("B13 without placed parts, nobody looks at the robot for them", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.apply;
    const { state, plan } = yield* world.settled;
    assert.isUndefined(placedIn(state));
    assert.notProperty(plan, "placed");
    assert.isFalse(world.onshape.calls.some(isAssemblyRead));
  }),
);

// The failures F1 to F12 of a part drawn from nothing are in the lane's list for placing parts.
const emptyStudio = (
  title: string,
  run: (world: World) => Effect.Effect<void, unknown, Scope.Scope>,
) =>
  scenario(`placing: ${title}`, run, [], (onshape) => {
    onshape.addAssembly({ name: "Robot", copies: [] });
  });
const plateTwice = [0.2, 0.3].map((x, at) =>
  placedAt(`Gusset ${at}`, { ...ofDraft, madeBy: OnshapeFeatureId.make("Extrude/1+0") }, x),
);

emptyStudio("F3 F8 a new part goes in with its copies, in one send and one merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.startPart(plate);
    yield* world.place(...plateTwice);
    yield* world.setTarget("here");
    yield* world.apply;
    const { state, plan } = yield* world.settled;
    assert.strictEqual(placedIn(state)?.count, 2);
    assert.strictEqual(plan.placed?.count, 2);
    // W9: main confirmed the studio was empty. Only the checks for the insert are needed.
    assert.isTrue(onshape.calls.some(configuration));
    assert.isFalse(onshape.calls.some(isTabsRead));
    assert.deepEqual(world.robotInMain(), []);
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    yield* world.refreshed;
    assert.deepEqual(summary(onshape.main().studio.features), summary(plate));
    const { featureId } = onshape.main().studio.features.find(({ name }) => name === "Extrude 1")!;
    assert.deepEqual(world.robotInMain(), [`${featureId} at 200`, `${featureId} at 300`]);
    assert.deepEqual(world.placing.parts, []);
  }),
);

emptyStudio("F4 a new part cannot leave its copies behind for another document", (world) =>
  Effect.gen(function* () {
    world.startPart(plate);
    yield* world.place(...plateTwice);
    const { revision } = world.draft();
    const before = world.onshape.calls.length;
    assert.strictEqual(yield* reasonOf(world.setTarget("elsewhere")), "assembly-elsewhere");
    assert.isNull(world.draft().manifest);
    assert.strictEqual(world.draft().revision, revision);
    assert.strictEqual(world.onshape.calls.length, before);
    // Without them it may go anywhere.
    world.placing.parts = [];
    yield* world.setTarget("elsewhere");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
  }),
);

emptyStudio("F13 copies that come after the part's link do not stay behind either", (world) =>
  Effect.gen(function* () {
    world.startPart(plate);
    yield* world.setTarget("elsewhere");
    yield* world.applyWith(undefined);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    yield* world.place(...plateTwice);
    assert.strictEqual(yield* reasonOf(world.merge), "assembly-elsewhere");
    yield* world.discard;
    assert.strictEqual(yield* reasonOf(world.applyWith(undefined)), "assembly-elsewhere");
    yield* world.setTarget("here");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(world.robotInMain().length, 2);
  }),
);

emptyStudio("F5 F7 a refused send is no dead end, and a list from before is not sent", (world) =>
  Effect.gen(function* () {
    world.startPart(plate);
    yield* world.place(plateTwice[0]!);
    const seen = { on: world.on, revision: world.placing.revision };
    yield* world.place(plateTwice[1]!);
    yield* world.setTarget("here");
    assert.strictEqual(yield* reasonOf(world.applyWith(seen)), "places-changed");
    yield* world.setTarget("here");
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(world.robotInMain().length, 2);
  }),
);

placing("B16 P9 the wrong robot or an old list is refused before anything is sent", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    const before = world.onshape.calls.length;
    const { revision } = world.placing;
    const { on } = world;
    const documentId = OnshapeDocumentId.make("9".repeat(24));
    const otherDocument = { on: { ...on, documentId }, revision };
    assert.strictEqual(yield* reasonOf(world.applyWith(otherDocument)), "assembly-elsewhere");
    const old = { on, revision: revision - 1 };
    assert.strictEqual(yield* reasonOf(world.applyWith(old)), "places-changed");
    assert.strictEqual(world.onshape.calls.length, before);
  }),
);

for (const [how, interference] of [
  ["never arrives", { lose: "request" }],
  ["is lost after it took effect", { lose: "answer" }],
  ["arrives twice", { twice: true }],
] as const) {
  placing(`B2 P2 the insert ${how}, and every part is in main once`, (world) =>
    Effect.gen(function* () {
      world.change(addBrace);
      yield* world.place(...twoBraces);
      world.onshape.interfere({ on: isInsert, ...interference });
      yield* world.apply;
      assert.notStrictEqual((yield* world.settled).state._tag, "ready-to-merge");
      assert.deepEqual(world.robotInMain(), untouched);
      const { state } = yield* world.settled;
      if (state._tag === "interrupted") {
        yield* world.apply;
        const ready = yield* world.settled;
        // The first branch may hold them twice by now, so it was left alone.
        assert.strictEqual(ready.replacedBranchIds.length, 1);
      } else {
        // Somebody else's work, as far as Weaver can tell.
        assert.strictEqual(stopReason(state), "branch-changed");
        yield* world.discard;
        yield* world.apply;
        yield* world.settled;
      }
      yield* world.merge;
      yield* world.landed;
      const brace = braceIn(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${brace} at 200`, `${brace} at 300`]);
    }),
  );
}

placing("B7 a send that was cut off does not go on with a part that was moved since", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    onshape.interfere({ on: isInsert, lose: "request" });
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    world.placing.parts = [placedAt("Spare wheel", known("Boss"), 0.7)];
    const before = onshape.calls.length;
    assert.strictEqual(yield* reasonOf(world.apply), "places-changed");
    assert.strictEqual(onshape.calls.length, before);
    yield* world.discard;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 700"]);
  }),
);

const PLACING_SAVES = 18;
for (let nth = 1; nth <= PLACING_SAVES; nth += 1) {
  placing(`B2 B8 Weaver dies right after save ${nth} of ${PLACING_SAVES}`, (world) =>
    Effect.gen(function* () {
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      const died = yield* world.dieAfterSave(nth);
      const drive = Effect.gen(function* () {
        yield* world.apply;
        yield* world.settled;
        yield* world.merge;
        return yield* Effect.never;
      });
      yield* Effect.raceFirst(died, drive);
      yield* world.restart;
      yield* finish(world);
      assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
      assert.deepEqual(world.placing.parts, []);
    }),
  );
}
placing("the saves that the scenarios above cut off are all there are", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* applyAndMerge(world);
    assert.strictEqual(world.saves(), PLACING_SAVES);
  }),
);

for (const [when, before] of [
  ["right before the insert", true],
  ["right after it", false],
] as const) {
  placing(`B3 somebody works on the branch ${when}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      const act = Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id));
      onshape.interfere({ on: isInsert, ...(before ? { before: act } : { after: act }) });
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    }),
  );
}

for (const [what, warp] of [
  [
    "moves the new part",
    (copies) => [...copies.slice(0, -1), { ...copies.at(-1)!, transform: rowsAt(9) }],
  ],
  [
    "takes another part",
    (copies) => [...copies.slice(0, -1), { ...copies.at(-1)!, partId: "Extrude/1+0" }],
  ],
  ["leaves the new part out", (copies) => copies.slice(0, -1)],
  ["adds one more", (copies) => [...copies, copyOf("Extra", "Boss", 7)]],
  [
    "moves what was there",
    (copies) => [{ ...copies[0]!, transform: rowsAt(5) }, ...copies.slice(1)],
  ],
  ["loses what was there", (copies) => copies.slice(1)],
] satisfies ReadonlyArray<
  readonly [string, (copies: ReadonlyArray<FakeCopy>) => ReadonlyArray<FakeCopy>]
>) {
  placing(`B4 P5 P6 Onshape answers 200 and ${what}, which is never offered for merge`, (world) =>
    Effect.gen(function* () {
      world.onshape.warpInserts(warp);
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "unexpected-result");
      yield* world.discard;
      assert.strictEqual(world.placing.parts.length, 1);
    }),
  );
}

const body = (partId: string, madeBy: string | null, nth: number, from: number): DraftBody => ({
  partId,
  name: partId,
  box: { min: [from, 0, 0], max: [from + 0.05, 0.01, 0.01] },
  part:
    madeBy === null
      ? null
      : { _tag: "draft", madeBy: OnshapeFeatureId.make(madeBy), nth, since: 2 },
});
placing("B5 a part that came out in another size than on screen is named on the card", (world) =>
  Effect.gen(function* () {
    // Such as an edit that this computer cannot build, so the robot shows it as of the last sync.
    world.placing.here = [body("here", "Boss", 0, 0)];
    const longer = body("Boss", "Boss", 0, 0);
    world.placing.inOnshape = [{ ...longer, box: { min: [0, 0, 0], max: [0.1, 0.01, 0.01] } }];
    const part = { ...ofDraft, madeBy: OnshapeFeatureId.make("Boss") };
    yield* world.place(
      placedAt("Long spacer", part, 0.4),
      placedAt("Spare base", known("Extrude/1+0"), 0.5),
    );
    yield* world.apply;
    assert.deepEqual(placedIn((yield* world.settled).state)?.maybeDifferent, ["Long spacer"]);
  }),
);

placing("B5 what a teammate may have reshaped since the sync is on the card", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const part = { ...ofDraft, madeBy: OnshapeFeatureId.make("Extrude/1+0") };
    yield* world.place(
      placedAt("Plate", part, 0.4),
      placedAt("Spare wheel", known("Boss"), 0.5),
      placedAt("Motor", known("JHD", BOUGHT), 0.6),
    );
    // A shape can change without any piece of the robot moving, such as by a hole.
    onshape.edit(onshape.mainId, "makes the boss longer", setValue("Boss", "depth", "9 mm"));
    yield* world.apply;
    const placed = placedIn((yield* world.settled).state);
    assert.deepEqual(placed?.changedSinceSync, []);
    assert.deepEqual(placed?.maybeDifferent, ["Plate", "Spare wheel"]);
    assert.strictEqual(world.placing.syncs, 1);
  }),
);

placing(
  "B5 a copy that was placed before main changed is on the card, also after a sync",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.5));
      // By then the robot has no other part from there, whose new shape the copy could be drawn in.
      onshape.edit(onshape.mainId, "makes the boss longer", setValue("Boss", "depth", "9 mm"));
      onshape.editRobot(onshape.mainId, ROBOT, () => []);
      world.sync();
      yield* world.place();
      yield* world.apply;
      const placed = placedIn((yield* world.settled).state);
      assert.deepEqual(placed?.changedSinceSync, []);
      assert.deepEqual(placed?.maybeDifferent, ["Spare wheel"]);
    }),
);

for (const [title, prepare, expected] of [
  ["a draft that is built here is as drawn", () => undefined, []],
  [
    "one that is not is named, also when its size is the same",
    (world) => (world.placing.isWhole = false),
    ["Brace"],
  ],
  [
    "a copy of a part that this very send changes is named",
    (world) => world.change(setValue("Boss", "depth", "9 mm")),
    ["Spare wheel"],
  ],
] satisfies ReadonlyArray<readonly [string, (world: World) => void, ReadonlyArray<string>]>) {
  placing(`B5 what the robot cannot show for sure is on the card: ${title}`, (world) =>
    Effect.gen(function* () {
      const part = { ...ofDraft, madeBy: OnshapeFeatureId.make("Extrude/1+0") };
      prepare(world);
      yield* world.place(
        placedAt("Brace", part, 0.4),
        placedAt("Spare wheel", known("Boss"), 0.5),
        placedAt("Motor", known("JHD", BOUGHT), 0.6),
      );
      yield* world.apply;
      assert.deepEqual(placedIn((yield* world.settled).state)?.maybeDifferent, expected);
      assert.strictEqual(world.placing.syncs, 0);
    }),
  );
}

for (const [title, here, inOnshape, expected] of [
  // Somebody replaced the feature in Onshape by another one, which also makes one body.
  ["is of another feature", ["Boss", 0], ["Extrude/1+0", 0], "placed-part-gone"],
  ["has another size, and no feature is known", ["Boss", 0], [null, 0.2], "placed-part-unclear"],
  // Such as a plate with other holes in it.
  ["has the same size, and no feature is known", ["Boss", 0], [null, 0], "placed-part-unclear"],
] as const) {
  placing(`B5 P12 the only body ${title}`, (world) =>
    Effect.gen(function* () {
      world.placing.here = [body("here", here[0], 0, here[1])];
      world.placing.inOnshape = [body("Boss", inOnshape[0], 0, inOnshape[1])];
      const part = { ...ofDraft, madeBy: OnshapeFeatureId.make("Boss") };
      yield* world.place(placedAt("Spare", part, 0.4));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.strictEqual(stopReason(state), expected);
      assert.isFalse(world.onshape.calls.some(isInsert));
    }),
  );
}

/** `Boss` makes two bodies here, one at the start and one 100 mm along X. */
const twoHere = [body("first", "Boss", 0, 0), body("second", "Boss", 1, 0.1)];
for (const [title, inOnshape, expected] of [
  // Not exactly where it is here, because Onshape draws round sides in other steps.
  [
    "are numbered the other way round",
    [body("Extrude/1+0", "Boss", 0, 0.1003), body("Boss", "Boss", 1, 0)],
    "Extrude/1+0",
  ],
  [
    "are too close to tell apart",
    [body("Boss", "Boss", 0, 0.1001), body("Extrude/1+0", "Boss", 1, 0.0999)],
    "placed-part-unclear",
  ],
  ["are three in Onshape", [...twoHere, body("Boss", "Boss", 2, 0.3)], "placed-part-unclear"],
  [
    "have no known feature in Onshape",
    [body("Boss", null, 0, 0.1), body("x", null, 0, 0)],
    "placed-part-unclear",
  ],
  [
    "are of another feature in Onshape",
    [body("Boss", "Extrude/1+0", 0, 0.1)].concat(body("x", "Extrude/1+0", 1, 0)),
    "placed-part-gone",
  ],
] as const) {
  placing(`B5 P12 two bodies of one feature ${title}`, (world) =>
    Effect.gen(function* () {
      world.placing.here = twoHere;
      world.placing.inOnshape = inOnshape;
      const part = { ...ofDraft, madeBy: OnshapeFeatureId.make("Boss"), nth: 1 };
      yield* world.place(placedAt("Second", part, 0.4));
      yield* world.apply;
      const { state } = yield* world.settled;
      if (expected !== "Extrude/1+0") {
        assert.strictEqual(stopReason(state), expected);
        assert.isFalse(world.onshape.calls.some(isInsert));
        return;
      }
      placedIn(state);
      yield* world.merge;
      yield* world.landed;
      assert.deepEqual(world.robotInMain(), [...untouched, `${expected} at 400`]);
    }),
  );
}

placing(
  "B5 two bodies that are nearly the same here are never both the same one in Onshape",
  (world) =>
    Effect.gen(function* () {
      world.placing.here = [body("a", "Boss", 0, 0.1), body("b", "Boss", 1, 0.1008)];
      world.placing.inOnshape = [
        body("Boss", "Boss", 0, 0.1002),
        body("Extrude/1+0", "Boss", 1, 0.3),
      ];
      const madeBy = OnshapeFeatureId.make("Boss");
      yield* world.place(
        placedAt("First", { ...ofDraft, madeBy }, 0.4),
        placedAt("Second", { ...ofDraft, madeBy, nth: 1 }, 0.5),
      );
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "placed-part-unclear");
      assert.isFalse(world.onshape.calls.some(isInsert));
    }),
);

placing("P2 the same part twice at the same place is never sent", (world) =>
  Effect.gen(function* () {
    yield* world.place(
      placedAt("Spare wheel", known("Boss"), 0.4),
      placedAt("Spare wheel again", known("Boss"), 0.4),
    );
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(stopReason(state), "placed-twice");
    assert.include(describeState(state), "Spare wheel again");
    assert.isFalse(world.onshape.calls.some(isInsert));
  }),
);

/** The insert's answer is lost, and both parts get into main by somebody's own merge, who then does this. */
const landUnheard = Effect.fn("landUnheard")(function* (
  world: World,
  meddle: (copy: FakeCopy) => FakeCopy,
) {
  const { onshape } = world;
  yield* world.place(
    placedAt("Spare wheel", known("Boss"), 0.4),
    placedAt("Spare base", known("Extrude/1+0"), 0.5),
  );
  onshape.interfere({ on: isInsert, lose: "answer" });
  yield* world.apply;
  assert.strictEqual((yield* world.settled).state._tag, "interrupted");
  onshape.mergeByHand(onshape.branches()[0]!.id);
  onshape.editRobot(onshape.mainId, ROBOT, (copies) =>
    copies.map((one, at) => (at < 2 ? one : meddle(one))),
  );
});
const moveIt = (one: FakeCopy) => ({ ...one, transform: rowsAt(one.partId === "Boss" ? 3 : 4) });

for (const [title, meddle] of [
  ["moves the parts", moveIt],
  ["switches them off", (one) => ({ ...one, suppressed: true })],
] satisfies ReadonlyArray<readonly [string, (copy: FakeCopy) => FakeCopy]>) {
  placing(`B6 the insert's answer is lost, and somebody merges that branch and ${title}`, (world) =>
    Effect.gen(function* () {
      yield* landUnheard(world, meddle);
      const landed = world.robotInMain();
      assert.strictEqual(landed.length, 4);
      const { parts } = world.placing;
      const asks = Effect.fn("asks")(function* (names: string) {
        yield* world.apply;
        const { state } = yield* world.settled;
        assert.strictEqual(stopReason(state), "maybe-placed");
        // All of them are named, because the user answers for all of them.
        assert.include(describeState(state), names);
        assert.deepEqual(world.robotInMain(), landed);
        yield* world.discard;
      });
      yield* asks("Spare wheel, Spare base");

      // They are the user's own, who takes them back. Undo brings one of them here again.
      world.placing.parts = [];
      world.placing.revision += 1;
      yield* world.restart;
      world.placing.parts = [parts[0]!];
      world.placing.revision += 1;
      yield* asks("Spare wheel");
      world.placing.parts = [];
      yield* world.place(placedAt("One more", known("Boss"), 0.6));
      yield* applyAndMerge(world);
      assert.deepEqual(world.robotInMain(), [...landed, "Boss at 600"]);
    }),
  );
}

const askAgain = Effect.fn("askAgain")(function* (world: World) {
  yield* world.apply;
  assert.strictEqual(stopReason((yield* world.settled).state), "maybe-placed");
  yield* world.discard;
});

placing(
  "B6 it was a teammate's part, and an answer about it says nothing about the next one",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      const add = (copy: FakeCopy) =>
        onshape.editRobot(onshape.mainId, ROBOT, (copies) => [...copies, copy]);
      onshape.interfere({ on: isInsert, lose: "request" });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      add(copyOf("Theirs", "Boss", 2));
      yield* askAgain(world);

      // The user knows that it is not theirs. Now this insert lands, and its answer is lost as well.
      onshape.interfere({ on: isInsert, lose: "answer" });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      onshape.mergeByHand(onshape.branches()[0]!.id);
      onshape.editRobot(onshape.mainId, ROBOT, (copies) => [
        ...copies.slice(0, -1),
        { ...copies.at(-1)!, transform: rowsAt(3) },
      ]);
      yield* askAgain(world);
      assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 2000", "Boss at 3000"]);

      // This one is a teammate's too, as far as the user knows. So it goes in.
      yield* applyAndMerge(world);
      assert.include(world.robotInMain(), "Boss at 400");
      assert.deepEqual(world.placing.parts, []);
    }),
);

placing("B6 an answer to the second try says nothing about the first one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    onshape.interfere({ on: isInsert, lose: "answer" });
    yield* world.apply;
    yield* world.settled;
    const first = onshape.branches()[0]!.id;
    yield* world.apply;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    // Now somebody merges the first one after all, and moves the part.
    onshape.mergeByHand(first);
    onshape.editRobot(onshape.mainId, ROBOT, (copies) => [
      ...copies.slice(0, -1),
      { ...copies.at(-1)!, transform: rowsAt(3) },
    ]);
    yield* world.merge;
    assert.strictEqual(stopReason((yield* world.settled).state), "maybe-placed");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 3000"]);
  }),
);

const ASKING_SAVES = 7;
for (let nth = 1; nth <= ASKING_SAVES; nth += 1) {
  placing(`B6 Weaver dies right after save ${nth} of ${ASKING_SAVES} before it asks`, (world) =>
    Effect.gen(function* () {
      yield* landUnheard(world, moveIt);
      const died = yield* world.dieAfterSave(nth);
      yield* Effect.raceFirst(died, Effect.andThen(world.apply, Effect.never));
      yield* world.restart;
      if ((yield* world.settled).state._tag === "interrupted") yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "maybe-placed");
      assert.strictEqual(world.robotInMain().length, 4);
    }),
  );
}
placing("B6 the saves before Weaver asks are all there are", (world) =>
  Effect.gen(function* () {
    yield* landUnheard(world, moveIt);
    const before = world.saves();
    yield* world.apply;
    yield* world.settled;
    assert.strictEqual(world.saves() - before, ASKING_SAVES);
  }),
);

placing(
  "B8 Weaver dies right after the merge, and the user only syncs and clears the branch away",
  (world) =>
    Effect.gen(function* () {
      world.change(addBrace);
      yield* world.place(placedAt("Left", ofDraft, 0.2));
      yield* world.apply;
      yield* world.settled;
      yield* world.place(placedAt("Right", ofDraft, 0.3));
      const reached = yield* Deferred.make<void>();
      const { mainId } = world.onshape;
      world.onshape.interfere({
        on: (call) => isListRead(call) && call.path.includes(mainId),
        before: Deferred.succeed(reached, undefined).pipe(Effect.andThen(never)),
      });
      yield* world.merge;
      yield* Deferred.await(reached);
      yield* world.restart;
      assert.strictEqual((yield* world.read)!.state._tag, "merged-unverified");
      world.sync();
      yield* world.discard;
      yield* world.apply;
      // The first one is known to be there, and only then does the other one go.
      assert.strictEqual(stopReason((yield* world.settled).state), "already-placed");
      yield* world.discard;
      yield* applyAndMerge(world);
      const brace = braceIn(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${brace} at 200`, `${brace} at 300`]);
    }),
);

placing(
  "B8 the insert never arrives, somebody merges the branch as it is, and the user only syncs",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addBrace);
      yield* world.place(...twoBraces);
      onshape.interfere({ on: isInsert, lose: "request" });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      onshape.mergeByHand(onshape.branches()[0]!.id);
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
      world.sync();
      yield* world.discard;
      yield* applyAndMerge(world);
      const brace = braceIn(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${brace} at 200`, `${brace} at 300`]);
    }),
);

placing(
  "sync keeping a placed addition still sends it and records its original identity",
  (world) =>
    Effect.gen(function* () {
      world.change(addBrace);
      yield* world.place(placedAt("Left", ofDraft, 0.2));
      const since = world.draft().historySince;
      world.onshape.edit(world.onshape.mainId, "changes depth", setValue("Boss", "depth", "9 mm"));
      yield* world.syncKeeping;
      yield* applyAndMerge(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${braceIn(world)} at 200`]);
      assert.isTrue(
        world.placing.newIds.some((one) => one.from === extrudeOf && one.since === since),
      );
    }),
);

placing(
  "B13 a new id that cannot be noted stops no send, and is noted with the next one",
  (world) =>
    Effect.gen(function* () {
      world.change(addBrace);
      world.placing.isDiskFull = true;
      yield* world.apply;
      yield* world.settled;
      // Placed later, so this send knows nothing of it.
      yield* world.place(placedAt("Left", ofDraft, 0.2));
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* world.refreshed;
      // One more send of features only, and still nothing can be noted.
      world.change(setValue("Boss", "depth", "9 mm"));
      const { parts } = world.placing;
      world.placing.parts = [];
      yield* applyAndMerge(world);
      assert.deepEqual(world.placing.newIds, []);
      world.placing.parts = parts;
      world.placing.isDiskFull = false;
      yield* applyAndMerge(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${braceIn(world)} at 200`]);
    }),
);

placing(
  "B8 a copy of the new part that was placed after the send goes in with the next one",
  (world) =>
    Effect.gen(function* () {
      world.change(addBrace);
      yield* world.place(placedAt("Left", ofDraft, 0.2));
      yield* world.apply;
      yield* world.settled;
      // Onshape calls the feature something else, and the draft does so after the merge.
      yield* world.place(placedAt("Right", ofDraft, 0.3));
      yield* world.merge;
      yield* world.landed;
      yield* world.refreshed;
      assert.deepEqual(
        world.placing.parts.map(({ name }) => name),
        ["Right"],
      );
      yield* applyAndMerge(world);
      const brace = braceIn(world);
      assert.deepEqual(world.robotInMain(), [...untouched, `${brace} at 200`, `${brace} at 300`]);
    }),
);

placing("B6 the merge arrives twice when only places were sent", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({ on: isMerge, twice: true });
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
    assert.deepEqual(world.placing.parts, []);
  }),
);

for (const how of [
  "lands",
  "is lost after it landed",
  "arrives late",
  "is made by hand",
] as const) {
  placing(`B7 a part is moved here before anybody knows of the merge, which ${how}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const moved = placedAt("Spare wheel", known("Boss"), 0.7);
      const move = () => void (world.placing.parts = [moved]);
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      yield* world.apply;
      const { branchWorkspaceId } = yield* world.settled;
      if (how === "is made by hand") {
        onshape.mergeByHand(branchWorkspaceId!);
        move();
        // What the user sees is not what this would merge.
        assert.strictEqual(yield* reasonOf(world.merge), "places-changed");
        yield* world.discard;
      } else {
        let sent: OnshapeCall | undefined;
        onshape.interfere({
          on: isMerge,
          before: Effect.sync(() => {
            sent = onshape.calls.at(-1);
            move();
          }),
          ...(how === "is lost after it landed" && { lose: "answer" }),
          ...(how === "arrives late" && { lose: "request" }),
        });
        yield* world.merge;
        yield* world.settled;
        if (how !== "lands") {
          yield* world.restart;
          yield* world.merge;
        }
        if (how === "arrives late") {
          assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
          onshape.arriveLate(sent!);
          yield* world.discard;
        }
      }
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      // It went in where it was sent. The user hears that the move did not, and it is not sent again.
      assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
      assert.deepEqual(world.placing.parts, []);
      assert.deepEqual(world.placing.movedTooLate, [moved]);
    }),
  );
}

placing("B6 P3 the user merges by hand in Onshape, and then clicks Merge as well", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* world.apply;
    const { branchWorkspaceId } = yield* world.settled;
    onshape.mergeByHand(branchWorkspaceId!);
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.deepEqual(world.placing.parts, []);
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
  }),
);

placing("B6 the user merges by hand and discards, and then sends the same places again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* world.apply;
    const { branchWorkspaceId } = yield* world.settled;
    onshape.mergeByHand(branchWorkspaceId!);
    yield* world.discard;
    assert.strictEqual((yield* world.read)!.state._tag, "merged");
    assert.deepEqual(world.placing.parts, []);
  }),
);

for (const lose of ["request", "answer"] as const) {
  placing(`B6 the ${lose} of the merge is lost when only places were sent`, (world) =>
    Effect.gen(function* () {
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      yield* world.apply;
      yield* world.settled;
      world.onshape.interfere({ on: isMerge, lose });
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      if (lose === "request") {
        assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
        yield* world.merge;
      }
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
      assert.deepEqual(world.placing.parts, []);
    }),
  );
}

placing("B6 P2 the same part at the same place is not put there a second time", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    const same = { ...copyOf("Theirs", "Boss", 0), transform: turnedAt(0.4) };
    onshape.editRobot(onshape.mainId, ROBOT, (copies) => [...copies, same]);
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(stopReason(state), "already-placed");
    assert.include(describeState(state), "Spare wheel");
    assert.isFalse(onshape.calls.some(isInsert));
  }),
);

placing("B7 a sent part that moved since is not merged at its old place", (world) =>
  Effect.gen(function* () {
    const sent = placedAt("Spare wheel", known("Boss"), 0.4);
    yield* world.place(sent);
    yield* world.apply;
    yield* world.settled;
    for (const now of [[], [placedAt("Spare wheel", known("Boss"), 0.7)]]) {
      world.placing.parts = now;
      assert.strictEqual(yield* reasonOf(world.merge), "places-changed");
    }
    assert.isFalse(world.onshape.calls.some(isMerge));

    // Moved back, and with one more that was not sent. That one stays for the next time.
    const later = placedAt("Later", known("Boss"), 0.9);
    world.placing.parts = [sent, later];
    yield* world.merge;
    yield* world.landed;
    assert.deepEqual(world.placing.parts, [later]);
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
  }),
);

placing("B9 the merge is answered, and the robot in main has none of them", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(...twoBraces);
    yield* world.apply;
    yield* world.settled;
    world.onshape.forgetRobotsInMerges();
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
    assert.strictEqual(world.placing.parts.length, 2);

    // They are still only here, so the user can move one and send both again.
    yield* world.discard;
    world.sync();
    const [left, right] = world.placing.parts;
    world.placing.parts = [{ ...left!, place: left!.place.with(12, 0.6) }, right!];
    world.onshape.rememberRobotsInMerges();
    yield* applyAndMerge(world);
    const brace = braceIn(world);
    assert.deepEqual(world.robotInMain(), [...untouched, `${brace} at 600`, `${brace} at 300`]);
  }),
);

placing("B10 the robot is gone from Onshape, which is found before anything is sent", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(...twoBraces);
    world.onshape.removeAssembly();
    yield* world.apply;
    assert.strictEqual(stopReason((yield* world.settled).state), "assembly-missing");
    assert.isFalse(world.onshape.calls.some(isAdd));
  }),
);

placing("B10 the part of a placed copy is gone", (world) =>
  Effect.gen(function* () {
    world.change(remove("Boss"));
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(stopReason(state), "placed-part-gone");
    assert.include(describeState(state), "Spare wheel");
  }),
);

placing(
  "B1 B11 P21 what others did to the robot is on the card, also when they do it late",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      onshape.editRobot(onshape.mainId, ROBOT, ([base, wheel]) => [
        { ...base!, transform: rowsAt(0.05) },
        wheel!,
        copyOf("Arm", "Boss", 2),
      ]);
      yield* world.apply;
      const moved = { pieceId: "Base", name: "Base <1>", change: "moved" } as const;
      const added = { pieceId: "Arm", name: "Arm <1>", change: "added" } as const;
      const first = placedIn((yield* world.settled).state);
      assert.deepEqual(first?.changedSinceSync, [moved, added]);
      assert.strictEqual(first?.others, 3);
      // So that the robot on screen has it too.
      assert.strictEqual(world.placing.syncs, 1);

      // Somebody goes on after the check, so the user has to look again.
      onshape.editRobot(onshape.mainId, ROBOT, (copies) =>
        copies.filter(({ id }) => id !== "Wheel"),
      );
      yield* world.merge;
      const again = placedIn((yield* world.settled).state);
      const gone = { pieceId: "Wheel", name: "Wheel <1>", change: "gone" } as const;
      assert.deepEqual(again?.changedSinceSync, [moved, added, gone]);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(world.robotInMain(), ["Extrude/1+0 at 50", "Boss at 2000", "Boss at 400"]);
    }),
);

// As recorded with real Onshape: what both sides did is there, and names do not tell the copies apart.
placing(
  "P8 somebody changes the robot in the moment before the merge, and all of it stays",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(
        placedAt("Spare wheel", known("Boss"), 0.138),
        placedAt("Spare base", known("Extrude/1+0"), 0.5),
      );
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      const edit = Effect.sync(() =>
        onshape.editRobot(onshape.mainId, ROBOT, ([base, wheel]) => [
          base!,
          { ...wheel!, transform: rowsAt(0.15) },
          { ...copyOf("Theirs", "Boss", 0.7), name: "Boss <1>" },
        ]),
      );
      onshape.interfere({ on: isMerge, before: edit });
      yield* world.merge;
      yield* world.landed;
      assert.deepEqual(world.robotInMain().toSorted(), [
        "Boss at 138",
        "Boss at 150",
        "Boss at 700",
        "Extrude/1+0 at 0",
        "Extrude/1+0 at 500",
      ]);
      assert.deepEqual(world.placing.parts, []);
    }),
);

placing("P10 a turn that is not exact is refused as a whole, and main has none of it", (world) =>
  Effect.gen(function* () {
    const [cos, sin] = [0.694658, 0.71934];
    const place = [1, 0, 0, 0, 0, cos, sin, 0, 0, -sin, cos, 0, 0.6, 0, 0, 1];
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4), {
      ...placedAt("Turned wheel", known("Boss"), 0.6),
      place,
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.deepInclude(state._tag === "failed" ? state.failure : null, {
      _tag: "rejected",
      step: "place",
    });
    assert.deepEqual(world.robotInMain(), untouched);
    assert.lengthOf(world.placing.parts, 2);
    // What the list of placed parts makes of the same turn goes in.
    world.placing.parts = world.placing.parts.map((one) => ({
      ...one,
      place: rigidPlace(one.place)!,
    }));
    yield* world.discard;
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.lengthOf(world.robotInMain(), 4);
  }),
);

placing(
  "B12 a mate moves another piece when its part changes, and the card names it",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "9 mm"));
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      yield* world.apply;
      const placed = placedIn((yield* world.settled).state);
      const lid = { pieceId: "Lid", name: "Lid <1>", change: "moved" } as const;
      assert.deepEqual(placed?.alsoChanged, [lid]);
      assert.deepEqual(placed?.changedSinceSync, []);
    }),
  [
    copyOf("Wheel", "Boss", 0.1),
    {
      ...copyOf("Lid", "Extrude/1+0", 0),
      transform: (features) => {
        const boss = features.find(({ featureId }) => featureId === "Boss");
        return rowsAt(valueOf(boss, "depth") === "9 mm" ? 0.009 : 0.005);
      },
    },
  ],
);

for (const [how, interference, expected] of [
  ["refuses the places", { answer: { status: 400, body: { message: "Not there." } } }, "place"],
  ["takes no more calls", { fail: new OnshapeBlockedError({ reason: "limited" }) }, "applying"],
] as const) {
  placing(`B15 Onshape ${how}, and nobody hears that all is on the branch`, (world) =>
    Effect.gen(function* () {
      yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
      world.onshape.interfere({ on: isInsert, ...interference });
      yield* world.apply;
      const { state } = yield* world.settled;
      const failure = state._tag === "failed" ? state.failure : null;
      const where =
        failure?._tag === "rejected"
          ? failure.step
          : failure?._tag === "onshape"
            ? failure.during
            : null;
      assert.strictEqual(where, expected);
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
    }),
  );
}

afterAll(() => {
  const directory = NodePath.join(import.meta.dirname, "../../../.logs");
  NodeFS.mkdirSync(directory, { recursive: true });
  const failed = report.filter((line) => line === "**FAIL**").length;
  const passed = report.filter((line) => line === "**PASS**").length;
  NodeFS.writeFileSync(
    NodePath.join(directory, "cad-batches.md"),
    [
      "# CAD batches against the stand-in Onshape",
      "",
      `${passed} scenarios passed, ${failed} failed. No real Onshape call was made.`,
      "",
      "## What each code guards against (L loses work, M damages main, R misreports, U traps the user)",
      "",
      ...Object.entries(FAILURES).map(([code, failure]) => `- ${code}: ${failure}`),
      "",
      ...report,
    ].join("\n"),
  );
});

// Names and colors of parts. The failures (N1 to N12) are in the lane's list for them.

/** For the only body of a feature, unless `given` says otherwise, where the world has them all. */
const lookOf = (
  madeBy: string,
  look: Pick<CadPartLook, "name" | "color"> & Partial<Pick<CadPartLook, "given">>,
  nth = 0,
) => ({
  madeBy: OnshapeFeatureId.make(madeBy),
  nth,
  given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const,
  ...look,
});
const graphite = [110, 115, 120] as const;
const named = lookOf("Boss", { name: "Front wheel", color: graphite });
const appearanceOf = ([red, green, blue]: readonly [number, number, number], opacity = 255) => ({
  isGenerated: false,
  color: { red, green, blue },
  opacity,
});
const looksOn = (state: CadBatchState) => {
  if (state._tag !== "ready-to-merge") assert.fail(describeState(state));
  return state.looks;
};
const looksInMain = ({ onshape }: World) => onshape.main().looks;

placing("N5 N7 a name and a color alone go in with one call and one merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.look(named, lookOf("Extrude/1+0", { color: [1, 2, 3] }));
    yield* world.apply;
    const { state, plan } = yield* world.settled;
    assert.deepEqual(looksOn(state), { count: 2, missing: [] });
    assert.strictEqual(plan.partLooks?.length, 2);
    assert.strictEqual(onshape.calls.filter(isSetLook).length, 2);
    assert.deepEqual(looksInMain(world), {});
    // The shape that the user looks at before they merge has them by then.
    assert.deepEqual(world.looksShown, [{ Boss: "Front wheel", "Extrude/1+0": undefined }]);
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    yield* world.refreshed;
    assert.deepEqual(looksInMain(world), {
      Boss: { name: "Front wheel", appearance: appearanceOf(graphite) },
      "Extrude/1+0": { appearance: appearanceOf([1, 2, 3]) },
    });
    assert.isUndefined(world.draft().partLooks);
    // The same again finds them in main, and writes nothing.
    world.look(named);
    yield* world.apply;
    assert.deepEqual(looksOn((yield* world.settled).state), { count: 1, missing: [] });
    assert.strictEqual(onshape.calls.filter(isSetLook).length, 2);
  }),
);

placing("N1 N9 a new part gets its name before its copies go on the robot", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    world.look(lookOf("new-brace", { name: "Tower brace" }));
    yield* world.place(...twoBraces);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(looksInMain(world), { [braceIn(world)]: { name: "Tower brace" } });
    const names = world.onshape.main().robots[ROBOT]?.map(({ name }) => name);
    assert.deepEqual(names?.slice(-2), ["Tower brace <1>", "Tower brace <1>"]);
  }),
);

placing(
  "N1 N2 a name whose part is gone or unclear is left out and said, and the rest goes",
  (world) =>
    Effect.gen(function* () {
      const body = (partId: string, nth: number, x: number): DraftBody => ({
        partId,
        name: "Pair",
        box: { min: [x, 0, 0], max: [x + 1, 1, 1] },
        part: { ...ofDraft, madeBy: OnshapeFeatureId.make("Extrude/1+0"), nth },
      });
      const boss = { ...body("Boss", 0, 0), part: { ...ofDraft, madeBy: named.madeBy } };
      // Two here and one there: nobody knows which of them it is.
      world.placing.here = [body("a", 0, 0), body("b", 1, 2), boss];
      world.placing.inOnshape = [body("Extrude/1+0", 0, 0), boss];
      const given = { count: 2, min: [2, 0, 0], max: [3, 1, 1] } as const;
      world.look(
        named,
        lookOf("Extrude/1+0", { name: "Second plate", given }, 1),
        lookOf("Fillet", { color: graphite }),
      );
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(looksOn(state), {
        count: 1,
        missing: [
          { madeBy: OnshapeFeatureId.make("Extrude/1+0"), nth: 1, name: "Second plate" },
          { madeBy: OnshapeFeatureId.make("Fillet"), nth: 0, name: "Fillet 1" },
        ],
      });
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(Object.keys(looksInMain(world)), ["Boss"]);
    }),
);

for (const [title, count, now] of [
  ["its neighbor is the only one left", 2, [[2, 3]]],
  [
    "another one came on the other side",
    2,
    [
      [2, 3],
      [6, 7],
    ],
  ],
  [
    "it moved past one that is all around it",
    2,
    [
      [-5, 5],
      [3, 4],
    ],
  ],
  [
    "it moved far away from one that is all around it",
    2,
    [
      [-5, 11],
      [30, 31],
    ],
  ],
  ["another one is the only one now", 1, [[2, 3]]],
  ["this computer has no shape to compare with", 2, null],
] as const)
  placing(`N1 a name does not go to the body that has its number now: ${title}`, (world) =>
    Effect.gen(function* () {
      const bodies = (now ?? [[2, 3]]).map(([from, to], nth): DraftBody => ({
        partId: "Extrude/1+0",
        name: "Plate",
        box: { min: [from, 0, 0], max: [to, 1, 1] },
        part: { ...ofDraft, madeBy: OnshapeFeatureId.make("Extrude/1+0"), nth },
      }));
      world.placing.here = now === null ? [] : bodies;
      world.placing.inOnshape = bodies;
      // It was the left one of two, from 0 to 1.
      const given = { count, min: [0, 0, 0], max: [1, 1, 1] } as const;
      world.look(lookOf("Extrude/1+0", { name: "Left plate", given }));
      world.change(addBrace);
      yield* world.apply;
      const looks = looksOn((yield* world.settled).state);
      assert.deepEqual(
        looks?.missing.map(({ name }) => name),
        ["Left plate"],
      );
      assert.isFalse(world.onshape.calls.some(isSetLook));
    }),
  );

placing("N3 a part that was see-through stays so", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.editLook(onshape.mainId, "Boss", { appearance: appearanceOf([9, 9, 9], 80) });
    world.sync();
    world.look(named);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(looksInMain(world).Boss?.appearance, appearanceOf(graphite, 80));
  }),
);

for (const [what, answer] of [
  [
    "says no inside a 200",
    {
      status: 200,
      body: { status: "FAILED", properties: [{ status: "FAILED", errorMessage: "No." }] },
    },
  ],
  ["refuses", { status: 400, body: { message: "No.", status: 400 } }],
] as const)
  placing(`N3 Onshape ${what}, and nothing is offered for merge`, (world) =>
    Effect.gen(function* () {
      world.look(named);
      world.onshape.interfere({ on: isSetLook, answer });
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(state, {
        _tag: "failed",
        failure: {
          _tag: "rejected",
          step: "look",
          operationIndex: null,
          status: answer.status,
          message: "No.",
        },
      });
      // The draft has it still, and can be sent again.
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
  );

for (const lose of ["request", "answer"] as const)
  placing(`N3 the ${lose} of a name is lost, and the next Apply finishes`, (world) =>
    Effect.gen(function* () {
      world.look(named);
      world.onshape.interfere({ on: isSetLook, lose });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      yield* finish(world);
      assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
    }),
  );

for (const [when, before] of [
  ["right before a name", true],
  ["right after it", false],
] as const)
  placing(`N4 somebody works on the branch ${when}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.look(named);
      const act = Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id));
      onshape.interfere({ on: isSetLook, ...(before ? { before: act } : { after: act }) });
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    }),
  );

for (const lose of ["request", "answer"] as const)
  placing(
    `N7 a merge of names alone whose ${lose} was lost is told from one that landed`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.look(named);
        yield* world.apply;
        yield* world.settled;
        onshape.interfere({ on: isMerge, lose });
        yield* world.merge;
        assert.strictEqual((yield* world.settled).state._tag, "interrupted");
        // "Check what happened" sends nothing. Then only a merge that never arrived is still to be made.
        yield* world.merge;
        const { state } = (yield* world.read)!;
        assert.strictEqual(state._tag, lose === "answer" ? "merged" : "ready-to-merge");
        assert.strictEqual(onshape.calls.filter(isMerge).length, 1);
        yield* finish(world);
        assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
        assert.strictEqual(onshape.calls.filter(isMerge).length, lose === "answer" ? 1 : 2);
      }),
  );

placing("N7 a merge that leaves the names behind is not called done", (world) =>
  Effect.gen(function* () {
    world.onshape.forgetLooksInMerges();
    world.look(named);
    yield* world.apply;
    yield* world.settled;
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "merged-unverified");
    assert.deepEqual(world.draft().partLooks, [named]);
    // Nor later, when main is another version for a reason of its own.
    world.onshape.editElsewhere(world.onshape.mainId);
    yield* world.merge;
    const { state } = (yield* world.read)!;
    assert.isTrue(state._tag === "merged-unverified" && state.lacksLooks);
    assert.deepEqual(world.draft().partLooks, [named]);
  }),
);

const NAMING_SAVES = 16;
for (let nth = 1; nth <= NAMING_SAVES; nth += 1)
  placing(`N3 Weaver dies right after save ${nth} of ${NAMING_SAVES} of a name`, (world) =>
    Effect.gen(function* () {
      world.look(named);
      const died = yield* world.dieAfterSave(nth);
      const drive = Effect.gen(function* () {
        yield* world.apply;
        yield* world.settled;
        yield* world.merge;
        return yield* Effect.never;
      });
      yield* Effect.raceFirst(died, drive);
      yield* world.restart;
      yield* finish(world);
      assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
    }),
  );
placing("the saves of a name that the scenarios above cut off are all there are", (world) =>
  Effect.gen(function* () {
    world.look(named);
    yield* applyAndMerge(world);
    assert.strictEqual(world.saves(), NAMING_SAVES);
  }),
);

placing("N7 a merge whose names nobody has looked for yet says so", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.forgetLooksInMerges();
    world.look(named);
    yield* world.apply;
    yield* world.settled;
    // The first look at main after the merge gets no answer.
    const isMainList = (call: OnshapeCall) =>
      isListRead(call) && call.path.includes(onshape.mainId);
    onshape.interfere({ on: isMainList, lose: "answer" });
    yield* world.merge;
    const { state } = yield* world.settled;
    assert.isTrue(state._tag === "merged-unverified" && state.lacksLooks);
    assert.deepEqual(world.draft().partLooks, [named]);
  }),
);

placing("N1 the only part of a feature keeps its name through a change of its size", (world) =>
  Effect.gen(function* () {
    world.placing.here = [
      {
        partId: "here",
        name: "Boss",
        box: { min: [-1, -1, 0], max: [9, 4, 2] },
        part: { ...ofDraft, madeBy: named.madeBy },
      },
    ];
    world.placing.inOnshape = world.placing.here.map((body) => ({ ...body, partId: "Boss" }));
    world.look(named);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
  }),
);

const bodyAt = (madeBy: string, partId: string, from: number): DraftBody => ({
  partId,
  name: partId,
  box: { min: [from, 0, 0], max: [from + 1, 1, 1] },
  part: { ...ofDraft, madeBy: OnshapeFeatureId.make(madeBy) },
});

for (const [title, thick, away] of [
  ["is somewhere else", 1, 2],
  ["is another thin one, less than a millimeter away", 0.0002, 0.0008],
] as const)
  placing(`N13 N21 a name does not go to the only body in Onshape when that ${title}`, (world) =>
    Effect.gen(function* () {
      const sheet = (partId: string, from: number): DraftBody => ({
        ...bodyAt("Boss", partId, 0),
        box: { min: [0, 0, from], max: [1, 1, from + thick] },
      });
      world.placing.here = [sheet("here", 0)];
      world.placing.inOnshape = [sheet("Boss", away)];
      world.look({ ...named, given: { count: 1, min: [0, 0, 0], max: [1, 1, thick] } });
      world.change(addBrace);
      yield* world.apply;
      const looks = looksOn((yield* world.settled).state);
      assert.deepEqual(
        [looks?.count, looks?.missing.map(({ name }) => name)],
        [0, ["Front wheel"]],
      );
      assert.isFalse(world.onshape.calls.some(isSetLook));
    }),
  );

placing("N15 a teammate gives a part the same name, and a discard is no merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const looks = [named, lookOf("Fillet", { name: "Of no part" })];
    world.look(...looks);
    yield* world.apply;
    assert.strictEqual(looksOn((yield* world.settled).state)?.missing.length, 1);
    onshape.editLook(onshape.mainId, "Boss", {
      name: "Front wheel",
      appearance: appearanceOf(graphite),
    });
    yield* world.discard;
    assert.strictEqual((yield* world.read)!.state._tag, "discarded");
    assert.deepEqual(world.draft().partLooks, looks);
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

for (const [what, missing] of [
  ["without one of the names", [lookOf("Fillet", { name: "Of no part" })]],
  ["before Weaver starts over on a newer main", []],
] as const)
  placing(`N16 the branch is merged by hand ${what}, and the draft keeps the names`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.forgetLooksInMerges();
      const looks = [named, ...missing];
      world.change(addBrace);
      world.look(...looks);
      yield* world.apply;
      onshape.mergeByHand((yield* world.settled).branchWorkspaceId!);
      for (const click of ["merge", "check what happened", "check once more"]) {
        yield* world.merge;
        const { state } = yield* world.settled;
        assert.isTrue(state._tag === "merged-unverified" && state.lacksLooks, click);
      }
      assert.deepEqual(world.draft().partLooks, looks);
    }),
  );

placing(
  "N19 a name missing on the second branch is not given up by a merge of the first that got lost",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const looks = [named, lookOf("Extrude/1+0", { name: "Plate" })];
      world.look(...looks);
      yield* world.apply;
      assert.deepEqual(looksOn((yield* world.settled).state)?.missing, []);
      onshape.interfere({ on: isMerge, lose: "request" });
      yield* world.merge;
      yield* world.settled;
      yield* world.merge;
      // Main goes on, and there the plate is somewhere else.
      onshape.editElsewhere(onshape.mainId);
      world.placing.inOnshape = [
        bodyAt("Boss", "Boss", 0),
        bodyAt("Extrude/1+0", "Extrude/1+0", 5),
      ];
      // Weaver first says that main may have it after all, and then builds a new branch on what main is now.
      let missing = 0;
      for (let click = 0; click < 3 && missing === 0; click += 1) {
        yield* world.merge;
        missing = looksOn((yield* world.settled).state)?.missing.length ?? 0;
      }
      assert.strictEqual(missing, 1);
      onshape.editLook(onshape.mainId, "Boss", {
        name: "Front wheel",
        appearance: appearanceOf(graphite),
      });
      yield* world.discard;
      assert.strictEqual((yield* world.read)!.state._tag, "discarded");
      assert.deepEqual(world.draft().partLooks, looks);
    }),
);

placing("N20 the whole branch is merged by hand, and Weaver finds the names in main", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addBrace);
    world.look(named);
    yield* world.apply;
    onshape.mergeByHand((yield* world.settled).branchWorkspaceId!);
    yield* world.merge;
    // The draft stays until the user syncs, as after any merge by hand that Weaver starts over on.
    assert.strictEqual((yield* finish(world))._tag, "merged");
    assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

placing(
  "N22 a name does not go on step by step to a part that is not where it was given",
  (world) =>
    Effect.gen(function* () {
      const sheet = (partId: string, from: number, to: number): DraftBody => ({
        ...bodyAt("Boss", partId, 0),
        box: { min: [0, 0, from], max: [1, 1, to] },
      });
      // It was thinner when it got its name. What Onshape has fits what it is now, and not what it was.
      world.look({ ...named, given: { count: 1, min: [0, 0, 0], max: [1, 1, 0.0002] } });
      world.placing.here = [sheet("here", 0, 0.0008)];
      world.placing.inOnshape = [sheet("Boss", 0.0003, 0.0005)];
      world.change(addBrace);
      yield* world.apply;
      assert.strictEqual(looksOn((yield* world.settled).state)?.missing.length, 1);
      assert.isFalse(world.onshape.calls.some(isSetLook));
    }),
);

// Onshape gives only the newest fifty entries of a history. The failures (H1 to H5) are in the lane's list.

const manyParts = Array.from({ length: 55 }, (_, at) =>
  extrude(`part-${at}`, `Part ${at}`, "Sketch", "8 mm"),
);
const addMany: Change = (features) => [...features, ...manyParts];
/** Something happens right after that many of these calls. */
const afterCall = (world: World, isOne: (call: OnshapeCall) => boolean, count: number) => {
  const { onshape } = world;
  onshape.interfere({
    on: (call) => isOne(call) && onshape.calls.filter(isOne).length === count,
    after: workInAnotherTab(onshape),
  });
};

for (const [when, count] of [
  ["near the start", 3],
  ["between two looks at the history", 45],
] as const)
  scenario(`H1 someone works in another tab ${when} of a send of more than 50 writes`, (world) =>
    Effect.gen(function* () {
      world.change(addMany);
      afterCall(world, isAdd, count);
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    }),
  );

placing("H2 H3 more than 50 parts and their names go in, with few looks at the history", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addMany);
    world.look(...manyParts.map(({ featureId }, at) => lookOf(featureId, { name: `Rib ${at}` })));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    const names = Object.values(looksInMain(world)).map(({ name }) => name);
    assert.deepEqual(names.toSorted(), manyParts.map((_, at) => `Rib ${at}`).toSorted());
    // One in the middle of the features, one at their end, and one for each forty names.
    assert.strictEqual(onshape.calls.filter(isHistoryRead).length, 4);
  }),
);

placing("H4 someone works on the branch between two groups of names", (world) =>
  Effect.gen(function* () {
    world.change(addMany);
    world.look(...manyParts.map(({ featureId }, at) => lookOf(featureId, { name: `Rib ${at}` })));
    // Right after the look at the first group.
    const { onshape } = world;
    let namedBefore = 0;
    onshape.interfere({
      on: (call) => isHistoryRead(call) && onshape.calls.some(isSetLook),
      after: Effect.suspend(() => {
        namedBefore = onshape.calls.filter(isSetLook).length;
        return workInAnotherTab(onshape);
      }),
    });
    yield* world.apply;
    assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    assert.strictEqual(namedBefore, 40);
  }),
);

for (const lose of ["request", "answer"] as const)
  placing(`H5 a long send whose ${lose} is lost after a look in the middle is finished`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addMany);
      onshape.interfere({
        on: (call) => isAdd(call) && onshape.calls.filter(isAdd).length === 48,
        lose,
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      assert.lengthOf(onshape.calls.filter(isHistoryRead), 1);
      yield* finish(world);
      const added = onshape.main().studio.features.filter(({ name }) => /^Part \d+$/.test(name));
      assert.lengthOf(added, manyParts.length);
      // Only a write that may have landed needs a new branch.
      assert.lengthOf(onshape.calls.filter(isCreateBranch), lose === "request" ? 1 : 2);
    }),
  );

for (const [title, answer] of [
  ["says nothing", () => [{ microversionId: "a".repeat(24), nextMicroversionId: "b".repeat(24) }]],
  ["is cut short", (now) => now.slice(0, 39)],
  ["is from before our writes", (now) => now.slice(-1)],
  ["is from before our last writes", (now) => now.slice(30)],
] satisfies ReadonlyArray<
  [string, (now: ReadonlyArray<Schema.Json>) => ReadonlyArray<Schema.Json>]
>)
  for (const isTouched of [true, false])
    scenario(
      `H6 a history that ${title} in the middle ${isTouched ? "hides nobody's work" : "stops nothing"}`,
      (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          world.change(addMany);
          if (isTouched) afterCall(world, isAdd, 3);
          onshape.interfere({
            on: isHistoryRead,
            answer: () => ({ status: 200, body: answer(onshape.branches()[0]!.history) }),
          });
          // One that is late is asked again at once, any other before the very next write.
          const isLate = title.startsWith("is from before");
          let writtenAtNext = 0;
          onshape.interfere({
            on: isHistoryRead,
            before: Effect.sync(() => (writtenAtNext = onshape.calls.filter(isAdd).length)),
          });
          if (!isTouched) {
            assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
            assert.strictEqual(writtenAtNext, isLate ? 40 : 41);
            // Once more right after, and at the end.
            return assert.lengthOf(onshape.calls.filter(isHistoryRead), 3);
          }
          yield* world.apply;
          assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
        }),
    );

scenario(
  "H7 work in another tab that later work pushes out of the history stops the send",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addMany);
      onshape.interfere({
        on: (call) => isAdd(call) && onshape.calls.filter(isAdd).length === 3,
        after: Effect.sync(() => {
          const { id } = onshape.branches()[0]!;
          onshape.editElsewhere(id);
          for (let nth = 0; nth < 14; nth += 1) onshape.edit(id, "saves again", (now) => now);
        }),
      });
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
    }),
);

scenario("H8 nothing new since the last look is nobody else's work", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    for (let nth = 0; nth < 10; nth += 1) onshape.editElsewhere(onshape.mainId);
    world.sync();
    world.change((features) => [...features, ...manyParts.slice(0, 41)]);
    onshape.interfere({
      on: (call) => isAdd(call) && onshape.calls.filter(isAdd).length === 41,
      answer: { status: 400, body: { message: "No.", status: 400 } },
    });
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.notStrictEqual(state._tag === "failed" && state.failure._tag, "stopped");
    assert.deepEqual(
      problemsOf(state).map(({ name }) => name),
      ["Part 40"],
    );
  }),
);

scenario(
  "H9 more than fifty writes that nobody could look at are never offered for merge",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addMany);
      // As for a batch that an older version began, which did not look before the end.
      for (let nth = 0; nth < 12; nth += 1)
        onshape.interfere({
          on: isHistoryRead,
          answer: () => ({ status: 200, body: onshape.branches()[0]!.history.slice(0, 5) }),
        });
      yield* world.apply;
      assert.strictEqual(stopReason((yield* world.settled).state), "branch-changed");
      // The next one looks in time.
      yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    }),
);

scenario(
  "H10 a long batch that an older version called ready is built again before its merge",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(addMany);
      yield* world.apply;
      yield* world.settled;
      const first = onshape.branches()[0]!.id;
      const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
      delete saved.historyRead;
      NodeFS.writeFileSync(world.file, JSON.stringify(saved));
      yield* world.restart;
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
      assert.isFalse(onshape.calls.some(isMerge));
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* world.refreshed;
      // Somebody's work may be on the first one, so it stays until the user says so.
      assert.deepEqual(
        onshape.branches().map(({ id }) => id),
        [first],
      );
      yield* world.discard;
      assert.lengthOf(onshape.branches(), 0);
    }),
);

const manyTables = Array.from({ length: 51 }, (_, at) => at.toString(16).padStart(24, "c"));
scenario(
  "H11 values in more than fifty Variable Studios go in, and a feature after them",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      for (const tab of manyTables) world.changeVariable("width", "50 mm", tab);
      world.change(addBrace);
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      // One for each table, and one at the end.
      assert.lengthOf(onshape.calls.filter(isHistoryRead), manyTables.length + 1);
    }),
  undefined,
  (onshape) => {
    for (const tab of manyTables) onshape.editTable(onshape.main().id, tab, () => sizes);
  },
);

// Sending what is on the robot without an open part of its document. The failures (W1 to W11) are in the
// lane's list.

placing("W1 W8 without an open part, Send opens one and brings the new parts into main", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    yield* world.sendPlaces();
    const { state, plan } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
    assert.deepEqual(world.openedTabs, ["e".repeat(24)]);
    assert.deepEqual(plan.operations, []);
    // Nothing was changed in the part, so its shape is no question, nor whether an assembly has lost a part.
    assert.notProperty(state, "shape");
    assert.deepEqual(world.comparing.asked, []);
    assert.isFalse(world.onshape.calls.some((call) => isTabsRead(call) || configuration(call)));
    // The assembly before the insert and after it, once each.
    assert.lengthOf(world.onshape.calls.filter(isReadOnBranch(world)), 2);
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
    assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, plate));
  }),
);

placing("W8 a send that fails after a part was opened goes on with that part", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    world.onshape.interfere({ on: isInsert, lose: "request" });
    yield* world.sendPlaces();
    assert.strictEqual((yield* world.settled).state._tag, "interrupted");
    // The part is open now, so this is the ordinary Send.
    yield* world.apply;
    yield* finish(world);
    assert.deepEqual(world.openedTabs, ["e".repeat(24)]);
    assert.deepEqual(world.robotInMain(), [...untouched, "Boss at 400"]);
  }),
);

placing("W3 without any Part Studio in the document nothing is opened or sent", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    world.placing.studios = [];
    assert.strictEqual(yield* reasonOf(world.sendPlaces()), "no-part-studio");
    assert.isFalse(world.isPartOpen());
    assert.isFalse(world.onshape.calls.some(isCreateBranch));
    // Once somebody has added one, the same click works.
    world.placing.studios = ["e".repeat(24)];
    yield* world.sendPlaces();
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
  }),
);

placing("W4 a part that was opened meanwhile is never replaced", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    // Of this document, with and without somebody's yes to close it.
    const { revision } = world.draft();
    assert.strictEqual(yield* reasonOf(world.sendPlaces()), "draft-changed");
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision)), "draft-changed");
    assert.deepEqual(world.openedTabs, []);
    assert.isFalse(world.onshape.calls.some(isCreateBranch));
  }),
);

placing("W5 a part of another document is only closed as the user saw it", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.importElsewhere();
    world.change(addBrace);
    const { revision } = world.draft();
    assert.strictEqual(yield* reasonOf(world.sendPlaces()), "draft-changed");
    // Somebody has worked on it since.
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision - 1)), "draft-changed");
    assert.deepEqual(world.openedTabs, []);
    assert.strictEqual(world.draft().revision, revision);
    yield* world.sendPlaces(revision);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.deepEqual(world.openedTabs, ["e".repeat(24)]);
  }),
);

placing("W5 a part whose send is still open is not closed", (world) =>
  Effect.gen(function* () {
    world.importElsewhere();
    world.change((features) => [...features, extrude("new-brace", "Brace", "Sketch", "8 mm")]);
    yield* world.applyWith(undefined);
    yield* world.settled;
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    const { revision } = world.draft();
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision)), "batch-in-progress");
    assert.deepEqual(world.openedTabs, []);
  }),
);

placing("W6 copies of the open part are not left behind by closing it", (world) =>
  Effect.gen(function* () {
    world.importElsewhere();
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    const { revision } = world.draft();
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision)), "assembly-elsewhere");
    assert.deepEqual(world.openedTabs, []);
  }),
);

placing("W7 goes past a Part Studio whose rollback bar is in the middle", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    world.placing.studios = ["c".repeat(24), "e".repeat(24)];
    yield* world.sendPlaces();
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.deepEqual(world.openedTabs, world.placing.studios);
  }),
);

placing("W7 goes past a Part Studio that somebody has deleted", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.importElsewhere();
    const { revision } = world.draft();
    // More than it would open.
    const gone = ["a", "b", "c", "d"].map((digit) => digit.repeat(24));
    const here = "e".repeat(24);
    world.placing.deleted = gone;
    world.placing.studios = gone;
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision)), "no-part-studio");
    assert.strictEqual(world.draft().revision, revision);
    world.placing.studios = [...gone, here];
    yield* world.sendPlaces(revision);
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.deepEqual(world.openedTabs, [here]);
  }),
);

placing("W4 a part that is opened while Send looks for one stays, with its edits", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    let theirs: unknown;
    world.opening.before = () => {
      world.openPart();
      world.change(addBrace);
      theirs = world.draft();
    };
    assert.strictEqual(yield* reasonOf(world.sendPlaces()), "draft-changed");
    assert.deepEqual(world.openedTabs, []);
    assert.deepEqual(world.draft(), theirs);
    assert.isFalse(world.onshape.calls.some(isCreateBranch));
  }),
);

placing("W9 edits to the part that Send just opened are not sent unseen", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.closePart();
    let theirs: unknown;
    world.opening.after = () => {
      world.change(addBrace);
      theirs = world.draft();
    };
    assert.strictEqual(yield* reasonOf(world.sendPlaces()), "draft-changed");
    assert.deepEqual(world.draft(), theirs);
    assert.isFalse(world.onshape.calls.some(isCreateBranch));
  }),
);

placing("W6 W9 new parts that change before a part is closed for them keep it open", (world) =>
  Effect.gen(function* () {
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    world.importElsewhere();
    world.change(addBrace);
    const { revision } = world.draft();
    // Undone in another window, a copy of the open part is back.
    world.opening.before = () => void (world.placing.revision += 1);
    assert.strictEqual(yield* reasonOf(world.sendPlaces(revision)), "places-changed");
    // Changed since the user looked: then nothing is even tried.
    const before = world.sendPlaces(revision);
    world.placing.revision += 1;
    assert.strictEqual(yield* reasonOf(before), "places-changed");
    assert.deepEqual(world.openedTabs, []);
    assert.strictEqual(world.draft().revision, revision);
    assert.isFalse(world.onshape.calls.some(isCreateBranch));
  }),
);

tableScenario("W1 the shape is still compared when only a value was changed", (world) =>
  Effect.gen(function* () {
    world.changeVariable();
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
    assert.property(state, "shape");
    // It can take a part away as well.
    assert.isTrue(world.onshape.calls.some(configuration));
  }),
);

// One click that sends and merges. The ways it could merge something it should not (S1 to S15) are in the
// lane's list. What a clean check is, is in whyAsk.test.ts.

const NOTHING_ELSE = {
  hasNewHole: false,
  isBranchOwn: true,
  isMainNewer: false,
  namesOldPart: false,
};
const wider = setValue("Fillet", "radius", "4 mm");
/** Nothing went into main, nothing goes on, and the user has the batch before them. */
const waits = Effect.fn("waits")(function* (
  world: World,
  state: CadBatchState["_tag"],
  /** Null when the user has not asked for a merge, or has taken that back. */
  reason: CadAskReason | null = null,
) {
  const batch = yield* world.rested;
  assert.strictEqual(batch.state._tag, state, describeState(batch.state));
  if (state !== "interrupted") assert.notProperty(batch, "agreed");
  assert.strictEqual(batch.asks?.reason ?? null, reason);
  assert.isFalse(world.onshape.calls.some(isMerge));
  return batch;
});

tableScenario("Preview: undo on another tab must not leave its edit on a reused branch", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    yield* world.built();
    const first = yield* previewed(world);
    if (first._tag !== "ready") return assert.fail(first._tag);
    world.restoreOther((base) => base);
    world.change(setValue("Fillet", "radius", "5 mm"));
    yield* world.built();
    const next = yield* previewed(world);
    if (next._tag !== "ready") return assert.fail(next._tag);
    assert.lengthOf(onshape.branches(), 1);
    assert.strictEqual((yield* world.sendAll).batchId, next.batchId);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.strictEqual(valueOf(onshape.main().studio.features[3], "radius"), "5 mm");
    assert.strictEqual(valueOf(onshape.main().tabs[SIDE]?.features[3], "radius"), "3 mm");
    assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
  }),
);

tableScenario("Preview: a sibling comparison leaves the selected picture for review", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    yield* world.built();
    const first = yield* previewed(world);
    if (first._tag !== "ready") return assert.fail(first._tag);
    const sent = yield* applyAndSettle(world);
    assert.strictEqual(sent.batchId, first.batchId);
    assert.strictEqual(sent.state._tag, "ready-to-merge");
    assert.deepEqual(
      world.comparing.asked.map(({ onshape }) => onshape.modelId),
      ["other tab", first.modelId],
    );
    assert.strictEqual(world.displayedModel(), first.modelId);
  }),
);

for (const mode of ["unchanged", "restored before Send", "restored before reopening"] as const) {
  tableScenario(`Preview: a second tab, ${mode}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      world.change(wider);
      world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
      yield* world.built();
      const first = yield* previewed(world);
      if (first._tag !== "ready") return assert.fail(first._tag);
      if (mode !== "unchanged") world.restoreOther(setValue("Fillet", "radius", "8 mm"));
      if (mode === "restored before reopening") {
        const next = yield* previewed(world);
        if (next._tag !== "ready") return assert.fail(next._tag);
        assert.notStrictEqual(next.batchId, first.batchId);
      }
      const sent = yield* world.sendAll;
      assert.strictEqual(sent.batchId === first.batchId, mode === "unchanged");
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      assert.lengthOf(onshape.calls.filter(isMerge), 1);
      assert.lengthOf(onshape.calls.filter(isCreateBranch), mode === "unchanged" ? 1 : 2);
      assert.strictEqual(
        valueOf(onshape.main().tabs[SIDE]?.features[3], "radius"),
        mode === "unchanged" ? "7 mm" : "8 mm",
      );
    }),
  );
}

// The same feature ids occur in both tabs. No partial merge, even on a late refusal,
// no second write of a shared row, no second branch or merge, no lost tab on restart.
for (const mode of ["one click", "restart", "lost answer", "refuse second tab"] as const)
  tableScenario(`document Send: ${mode}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      world.change(setValue("Fillet", "radius", "4 mm"));
      world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
      if (mode === "refuse second tab")
        onshape.interfere({
          on: (call) => isUpdate(call) && call.path.includes(SIDE),
          answer: { status: 400 },
        });
      if (mode === "restart" || mode === "lost answer") {
        const ready = yield* applyAndSettle(world);
        assert.strictEqual(ready.state._tag, "ready-to-merge", describeState(ready.state));
        if (mode === "lost answer") {
          onshape.interfere({ on: isMerge, lose: "answer" });
          yield* world.merge;
          yield* world.settled;
        }
        yield* world.restart;
        yield* world.merge;
      } else yield* world.sendAll;
      const end = yield* world.rested;
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(onshape.calls.filter(isUpdate), 2);
      const main = onshape.main();
      const failed = mode === "refuse second tab";
      assert.strictEqual(end.state._tag, failed ? "failed" : "merged", describeState(end.state));
      assert.lengthOf(onshape.calls.filter(isMerge), failed ? 0 : 1);
      assert.strictEqual(valueOf(main.studio.features[3], "radius"), failed ? "3 mm" : "4 mm");
      assert.strictEqual(valueOf(main.tabs[SIDE]?.features[3], "radius"), failed ? "3 mm" : "7 mm");
      if (failed) {
        if (end.state._tag !== "failed" || end.state.failure._tag !== "rebuild-failed")
          return assert.fail(describeState(end.state));
        assert.match(end.state.failure.problems[0]!.name, /^Arm \/ /);
        assert.isNull(end.state.failure.problems[0]!.operationIndex);
        assert.deepEqual(main.tables[SIZES], sizes);
        assert.strictEqual(valueOf(world.draft().workingFeatures[3], "radius"), "4 mm");
      } else assert.deepEqual(sizesIn(world), newSizes);
    }),
  );

// A refusal must not identify an unrelated operation on the selected tab.
tableScenario("document Send: a sibling rejection has no selected feature index", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    world.onshape.interfere({
      on: (call) => isUpdate(call) && call.path.includes(SIDE),
      answer: { status: 403 },
    });
    yield* world.sendAll;
    const { state } = yield* waits(world, "failed");
    if (state._tag !== "failed" || state.failure._tag !== "rejected")
      return assert.fail(describeState(state));
    assert.isNull(state.failure.operationIndex);
  }),
);

// Selecting an unchanged tab must neither hide the work nor require a second click.
tableScenario("document Send: only the other tab changed", (world) =>
  Effect.gen(function* () {
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    yield* world.sendAll;
    const end = yield* world.rested;
    assert.strictEqual(end.state._tag, "merged", describeState(end.state));
    const { onshape } = world;
    assert.lengthOf(onshape.calls.filter(isUpdate), 1);
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
    assert.strictEqual(valueOf(onshape.main().studio.features[3], "radius"), "3 mm");
    assert.strictEqual(valueOf(onshape.main().tabs[SIDE]?.features[3], "radius"), "7 mm");
  }),
);

// A clean tab drops out of the next batch. Restoring its add after restart must still
// detect the id assigned by the earlier merge before sending a second copy to the branch.
tableScenario("document Send: remembers an add across a send of another part", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const add = addLast(fillet("new-fillet", "Boss fillet", "Boss", "1 mm"));
    world.editOther(SIDE, add);
    yield* applyAndMerge(world);
    const added = () =>
      onshape.main().tabs[SIDE]!.features.filter(({ name }) => name === "Boss fillet");
    assert.lengthOf(added(), 1);
    world.change(wider);
    yield* applyAndMerge(world);
    yield* world.restart;
    world.restoreOtherHistory();
    const before = onshape.calls.filter(isAdd).length;
    const { state } = yield* applyAndSettle(world);
    assert.strictEqual(state._tag, "failed", describeState(state));
    assert.lengthOf(onshape.calls.filter(isAdd), before);
    assert.strictEqual(
      problemsOf(state)[0]!.reason,
      "An earlier send already put this into the main workspace.",
    );
    assert.lengthOf(added(), 1);
  }),
);

// Main can move without ever receiving the sibling's new feature. A clean selected tab
// then says nothing about whether the branch landed, even when discarding it.
tableScenario("document Send: discard after an unrelated main change", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.editOther(SIDE, addLast(fillet("new-fillet", "Boss fillet", "Boss", "1 mm")));
    const ready = yield* applyAndSettle(world);
    assert.strictEqual(ready.state._tag, "ready-to-merge", describeState(ready.state));
    onshape.editElsewhere(onshape.mainId);
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
    assert.isEmpty(onshape.branches());
    assert.isEmpty(onshape.calls.filter(isMerge));
  }),
);
tableScenario("document Send: ask about a different shape in a hidden part", (world) =>
  Effect.gen(function* () {
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    world.comparing.check = differsAt();
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "shape-differs");
    assert.isEmpty(world.onshape.calls.filter(isMerge));
  }),
);
tableScenario("document Send: disclose a skipped comparison on another tab", (world) =>
  Effect.gen(function* () {
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    world.comparing.check = { _tag: "not-compared", reason: "not-built-here" };
    yield* world.sendAll;
    const end = yield* world.rested;
    assert.isTrue(end.agreed?.isShapeUnsure);
  }),
);

// A shared value must not need a second click just because it is shared. A new problem, a
// hidden feature, a lost part or an incomplete check must still prevent an unattended merge.
tableScenario(
  "one click: shared value reports the other tabs after merging, even on reopening",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
      onshape.addAssembly({ name: "Gearbox", copies: [] });
      world.changeVariable();
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.strictEqual(batch.state._tag, "merged", describeState(batch.state));
      assert.deepEqual(sizesIn(world), newSizes);
      assert.lengthOf(onshape.calls.filter(isListOf(SIDE)), 1);
      yield* world.refreshed;
      yield* world.restart;
      assert.deepEqual((yield* world.read)?.agreed, {
        alsoChanges: { partStudios: ["Side plate"], notChecked: [], assemblies: ["Gearbox"] },
      });
    }),
);

for (const status of ["WARNING", "ERROR", "UNKNOWN"] as const)
  for (const old of [true, false])
    tableScenario(
      `one click: shared value with ${old ? "old" : "new"} ${status} in another tab`,
      (world) =>
        Effect.gen(function* () {
          world.onshape.addStudio({
            ...breaksSide,
            status: (tables) => (old || widthIn(tables) === "50 mm" ? status : "OK"),
          });
          world.changeVariable();
          yield* world.sendAll;
          if (old) assert.strictEqual((yield* world.rested).state._tag, "merged");
          else if (status !== "WARNING") yield* waits(world, "failed");
          else {
            const { state } = yield* waits(world, "ready-to-merge", "other-tabs");
            assert.deepInclude(state._tag === "ready-to-merge" && state.alsoChanges, {
              warnings: ["Side plate"],
            });
          }
        }),
    );

tableScenario("one click: shared value with a hidden feature waits", (world) =>
  Effect.gen(function* () {
    world.onshape.addStudio({ ...breaksSide, status: () => "OK", isRolledBack: true });
    world.changeVariable();
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "other-tabs");
  }),
);

tableScenario(
  "one click: shared value with an old error while main moves is checked again",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addStudio({ ...breaksSide, status: () => "ERROR" });
      onshape.interfere({
        on: (call) => isListOf(SIDE)(call) && call.path.includes(onshape.mainId),
        before: Effect.sync(() => onshape.editElsewhere(onshape.mainId)),
      });
      world.changeVariable();
      yield* world.sendAll;
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
    }),
);

for (const why of ["no model", "unidentified body", "nothing else to send"] as const)
  scenario(`one click: skipped appearance waits with ${why}`, (world) =>
    Effect.gen(function* () {
      if (why !== "nothing else to send") world.change(wider);
      if (why === "no model") world.breakModels("fail");
      if (why === "unidentified body") world.placing.inOnshape = [];
      world.look(lookOf("Fillet", { color: graphite }));
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge", "look");
      assert.lengthOf(world.draft().partLooks ?? [], 1);
    }),
  );

scenario("one click: a missing color does not hold back the geometry", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.look(lookOf("Fillet", { color: graphite }));
    yield* world.sendAll;
    const batch = yield* world.rested;
    assert.strictEqual(batch.state._tag, "merged", describeState(batch.state));
    assert.deepEqual(batch.agreed, { missingLooks: ["Fillet 1"] });
    assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, wider(plate)));
    assert.isFalse(world.onshape.calls.some(isSetLook));
  }),
);

for (const failures of [1, 2])
  scenario(`one click: retries only the missing assembly read (${failures} failures)`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addAssembly({ name: "Gearbox", copies: [] });
      onshape.addAssembly({ name: "Frame", copies: [] });
      const first = (call: OnshapeCall) => isAssemblyRead(call) && call.path.includes(ROBOT);
      for (let i = 0; i < failures; i++) onshape.interfere({ on: first, lose: "answer" });
      world.change(remove("Boss"));
      yield* world.sendAll;
      if (failures === 1) assert.strictEqual((yield* world.rested).state._tag, "merged");
      else yield* waits(world, "ready-to-merge", "assembly");
      assert.lengthOf(onshape.calls.filter(first), 2);
      assert.lengthOf(onshape.calls.filter(isAssemblyRead), 3);
    }),
  );

// Identical feature lists alone cannot prove that a teammate only touched an unrelated tab.
for (const what of [
  "robot",
  "gap",
  "table",
  "duplicate name",
  "unknown history",
  "derived",
] as const)
  placing(`one click: proof of an unrelated edit in main (${what})`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      if (what === "table") onshape.editTable(onshape.mainId, SIZES, () => sizes);
      if (what === "duplicate name") onshape.addStudio({ tab: SIDE, name: "Robot", uses: [] });
      if (what === "derived") world.change(addLast(feature("new", "importDerived", "Derived", [])));
      else world.change(wider);
      onshape.editRobot(onshape.mainId, ROBOT, () => [copyOf("Base", "Extrude/1+0", 0.2)]);
      const mainHistory = (call: OnshapeCall) =>
        isHistoryRead(call) && call.path.includes(onshape.mainId);
      if (what === "gap" || what === "unknown history")
        onshape.interfere({
          on: mainHistory,
          answer: {
            status: 200,
            body: what === "gap" ? [{ ...onshape.main().history[0], nextMicroversionId: "" }] : [],
          },
        });
      world.comparing.check = { _tag: "not-compared", reason: "out-of-time" };
      yield* world.sendAll;
      if (what === "robot") {
        assert.strictEqual((yield* world.rested).state._tag, "merged");
        assert.lengthOf(onshape.calls.filter(mainHistory), 1);
      } else yield* waits(world, "ready-to-merge", "others-changed");
    }),
  );

placing("one click: Stop while proving main changed elsewhere takes back the merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    onshape.editRobot(onshape.mainId, ROBOT, () => [copyOf("Base", "Extrude/1+0", 0.2)]);
    world.comparing.check = { _tag: "not-compared", reason: "out-of-time" };
    const stopped = yield* Deferred.make<Exit.Exit<CadBatch, unknown>>();
    onshape.interfere({
      on: (call) => isHistoryRead(call) && call.path.includes(onshape.mainId),
      before: Effect.exit(world.stopSend).pipe(
        Effect.flatMap((exit) => Deferred.succeed(stopped, exit)),
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      ),
    });
    yield* world.sendAll;
    assert.isTrue(Exit.isSuccess(yield* Deferred.await(stopped)));
    yield* waits(world, "ready-to-merge");
  }),
);

scenario("one click: a clean change goes into main, and its branch is gone", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    assert.deepEqual((yield* world.sendAll).agreed, {});
    const batch = yield* world.rested;
    assert.strictEqual(batch.state._tag, "merged", describeState(batch.state));
    assert.deepEqual(batch.agreed, {});
    yield* world.refreshed;
    assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, wider(plate)));
    assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    assert.lengthOf(world.onshape.branches(), 0);
    assert.deepEqual(world.draft().baseFeatures, world.draft().workingFeatures);
  }),
);

placing("one click: new parts go into main with the change that makes them", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", JSON.stringify(state));
    assert.lengthOf(world.robotInMain(), untouched.length + 1);
  }),
);

placing("one click: S2 a new part that the same send makes different waits for the user", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    yield* world.place(placedAt("Spare wheel", known("Boss"), 0.4));
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "placed-part");
    assert.deepInclude(state._tag === "ready-to-merge" && state.placed, {
      maybeDifferent: ["Spare wheel"],
    });
    assert.deepEqual(world.robotInMain(), untouched);
  }),
);

scenario(
  "one click: S4 a shape that nobody could compare is merged, a different one is not",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.check = differsAt();
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge", "shape-differs");
      yield* world.discard;
      world.comparing.check = { _tag: "not-compared", reason: "out-of-time" };
      yield* world.sendAll;
      const { state, agreed } = yield* world.rested;
      assert.strictEqual(state._tag, "merged");
      assert.deepEqual(agreed, { isShapeUnsure: true });
    }),
);

// The slow reads of a large part. None of them may keep the merge waiting for nothing, or let anything through.
const isFaces = ({ path }: OnshapeCall) => path.endsWith("/gltf");
const NOT_HERE = { _tag: "not-compared", reason: "not-built-here" } as const;

// No single-tab shortcut can publish a partial document check or repeat the table scan.
tableScenario("document Send: a known preview mismatch still checks both parts", (world) =>
  Effect.gen(function* () {
    // The same third tab is visible to both edited parts. Only one should look it up.
    world.onshape.addStudio({ tab: COVER, name: "Cover", uses: [SIZES] });
    world.changeVariable();
    world.change(wider);
    world.editOther(SIDE, setValue("Fillet", "radius", "7 mm"));
    world.comparing.before = NOT_HERE;
    yield* world.sendAll;
    const end = yield* world.rested;
    assert.strictEqual(end.state._tag, "merged", describeState(end.state));
    assert.isUndefined(end.isUnseen);
    assert.deepEqual(
      world.comparing.asked.map(({ base }) => base.elementId),
      [SIDE, end.plan.source.elementId],
    );
    assert.lengthOf(
      world.onshape.calls.filter(({ path }) => path.includes(COVER) && path.endsWith("/variables")),
      1,
    );
  }),
);

// A second click replaces the first batch. The assembly itself must still serve the sent
// picture, even if the branch mesh arrived before its positions or the robot worker is busy.
for (const delay of [
  "mesh",
  "positions",
  "failed positions",
  "worker",
  "none",
  "editing",
  "twice",
  "queued local",
  "queued exact",
  "withdrawn",
  "withdraw then edit",
  "edit then blocked",
  "retained original",
  "retained then blocked",
  "exact then withdraw",
  "withdraw then exact",
] as const) {
  scenario(
    `quick second Send keeps the sent robot, waiting on ${delay}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape, placing } = world;
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const pause = Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const shape = (length: number) => {
          const { faces, edges } = syntheticTessellation([
            { id: "Boss", size: [length, 0.02, 0.02], holes: 0, segments: 8, position: [0, 0, 0] },
          ]);
          return {
            facesGlb: syntheticGlb(faces),
            edgesJson: new TextEncoder().encode(JSON.stringify(edges)),
          };
        };
        let initial = shape(0.6);
        const bridge = OnshapeBridge.OnshapeBridge.of({
          session: Stream.make(owner),
          call: (call) => {
            if (isFaces(call))
              return Effect.succeed({ status: 200, headers: {}, bytes: initial.facesGlb });
            if (call.path.endsWith("/tessellatededges"))
              return Effect.succeed({ status: 200, headers: {}, bytes: initial.edgesJson });
            return onshape.call(call);
          },
        });
        const store = yield* Layer.build(
          CadModels.layer.pipe(
            Layer.provide(AssetSigner.layer),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "sent-drawing-" })),
            Layer.provideMerge(NodeCrypto.layer),
            Layer.provideMerge(NodeServices.layer),
          ),
        );
        const shapes = Context.get(store, CadModels.CadShapes);
        let saving = Effect.void;
        const startAssembly = Layer.build(Layer.fresh(CadAssemblies.layer)).pipe(
          Effect.provideService(OnshapeBridge.OnshapeBridge, bridge),
          Effect.provideService(CadModels.CadShapes, {
            ...shapes,
            saveAssembly: (input) => saving.pipe(Effect.andThen(shapes.saveAssembly(input))),
          }),
          Effect.provide(store),
        );
        const assemblies = Context.get(yield* startAssembly, CadAssemblies.CadAssemblies);
        placing.holdDrawing = assemblies.holdDrawing;
        placing.keepSentDrawing = (input) => assemblies.keepSentDrawing(input).pipe(Effect.orDie);
        const tab = world.draft().manifest!.source;
        yield* assemblies.open({
          threadId,
          url: `https://cad.onshape.com/documents/${tab.documentId}/w/${tab.workspaceId}/e/${ROBOT}`,
        });
        const status = assemblies.status({ threadId });
        const before = Option.getOrThrow(
          yield* status.pipe(
            Stream.filter((s) => s?.isLoading === false),
            Stream.runHead,
          ),
        )!;
        const save = (length: number) =>
          shapes
            .saveShape({
              threadId,
              ...shape(length),
              partColors: new Map(),
              solidParts: new Map(),
            })
            .pipe(Effect.map((id) => id!));
        const modelId = yield* save(0.36);
        placing.branchModel = yield* save(0.361);
        world.changeVariable();
        yield* world.built(false, {
          level: "probable",
          modelId,
          made: [{ partId: "Boss", name: "Plate", syncedPartId: "Boss" }],
          doubtful: [],
          features: [],
          leftOut: [],
        });
        const input = {
          threadId,
          tab,
          draftRevision: world.draft().revision,
          baseModelId: before.robot!.modelId,
          partIds: new Map([["Boss", "Boss"]]),
        };
        const local = yield* assemblies.drawDraft({ ...input, modelId });
        assert.isNotNull(local);
        const retained = delay === "retained original" || delay === "retained then blocked";
        const approved = Option.getOrThrow(yield* Stream.runHead(world.localDrawing))!.result!
          .partly!;
        if (retained) {
          // The reused picture need not occupy the draft slot. Only its
          // display file and size inputs are available at the click.
          yield* assemblies.drawDraft({
            ...input,
            draftRevision: input.draftRevision - 1,
            modelId: yield* save(0.27),
          });
          yield* world.originalDrawing({
            source: tab,
            baseModelId: before.robot!.modelId,
            robot: before.ref.elementId,
            draftRevision: input.draftRevision,
            modelId: local!.modelId,
            partModelId: modelId,
            replacements: local!.replacements,
            partly: approved,
          });
        }
        let expected = local!.modelId;
        let finishDrawing = Effect.void;
        const rejected =
          delay === "withdraw then edit" ||
          delay === "edit then blocked" ||
          delay === "retained then blocked";
        const corrected = delay === "exact then withdraw" || delay === "withdraw then exact";
        const editing =
          retained ||
          rejected ||
          corrected ||
          ["editing", "twice", "queued local", "queued exact"].includes(delay);
        let correct = Effect.void;
        if (
          delay === "mesh" ||
          delay === "withdrawn" ||
          (editing && delay !== "queued exact" && !corrected)
        )
          world.comparing.before = NOT_HERE;
        else {
          const shown = yield* previewed(world);
          if (shown._tag !== "ready" || !shown.microversionId)
            return assert.fail("missing branch mesh");
          if (corrected) {
            correct = assemblies
              .drawDraft({
                ...input,
                exact: true,
                preview: shown.microversionId,
                modelId: shown.modelId,
              })
              .pipe(
                Effect.orDie,
                Effect.map((drawing) => {
                  expected = drawing!.modelId;
                  assert.notStrictEqual(expected, local!.modelId);
                }),
              );
          } else {
            if (delay === "positions") onshape.interfere({ on: isAssemblyRead, before: pause });
            if (delay === "failed positions")
              onshape.interfere({ on: isAssemblyRead, answer: { status: 403 } });
            if (delay === "worker") saving = pause;
            const exact = yield* Effect.forkScoped(
              assemblies.drawDraft({
                ...input,
                exact: true,
                preview: shown.microversionId,
                modelId: shown.modelId,
              }),
            );
            if (delay === "none" || delay === "queued exact")
              expected = (yield* Fiber.join(exact))!.modelId;
            else if (delay === "failed positions") assert.isNull(yield* Fiber.join(exact));
            else {
              yield* Deferred.await(reached).pipe(Effect.timeout("2 seconds"));
              finishDrawing = Fiber.join(exact).pipe(Effect.orDie, Effect.asVoid);
            }
          }
        }
        const check = Effect.gen(function* () {
          const robot = Option.getOrThrow(yield* Stream.runHead(status))!.robot!;
          assert.strictEqual(robot.modelId, expected);
          assert.isTrue(robot.isUnconfirmed);
          assert.isFalse(robot.isWhole);
          assert.strictEqual((yield* assemblies.readModel({ threadId })).modelId, expected);
        });
        if (editing || delay === "withdrawn") {
          world.keepLaterEdits();
          onshape.interfere({ on: isMerge, before: pause });
        }
        const sent = yield* world.sendAll;
        if (delay === "withdrawn") {
          yield* Deferred.await(reached).pipe(Effect.timeout("3 seconds"));
          yield* world.built(false);
          yield* Deferred.succeed(release, undefined);
          yield* world.refreshed;
          assert.strictEqual(
            (yield* assemblies.readModel({ threadId })).modelId,
            before.robot!.modelId,
          );
          return;
        }
        if (editing) {
          yield* Deferred.await(reached).pipe(Effect.timeout("3 seconds"));
          if (delay === "exact then withdraw") yield* correct;
          if (delay === "withdraw then edit" || corrected) yield* world.withdrawDrawing;
          if (delay === "withdraw then exact") yield* correct;
          for (const size of delay === "twice" ? [48, 50] : [48]) {
            world.changeVariable("width", size + " mm");
            const newer = yield* save(size / 100);
            yield* world.built(false, {
              level: "probable",
              modelId: newer,
              made: [{ partId: "Boss", name: "Plate", syncedPartId: "Boss" }],
              doubtful: [],
              features: [],
              leftOut: [],
            });
            const next = yield* assemblies.drawDraft({
              ...input,
              modelId: newer,
              draftRevision: world.draft().revision,
            });
            assert.isNotNull(next);
            assert.notStrictEqual(next!.modelId, expected);
          }
          if (delay === "edit then blocked" || delay === "retained then blocked")
            world.comparing.withdrawn.add(approved);
          if (delay === "queued exact" || delay === "queued local")
            yield* world.queueAfter(sent.batchId);
          yield* Deferred.succeed(release, undefined);
          yield* world.refreshed;
          if (rejected) {
            const unchanged = Option.getOrThrow(yield* Stream.runHead(status))!;
            assert.deepEqual(unchanged.robot, before.robot);
            assert.deepEqual(unchanged.ref, before.ref);
            return;
          }
          yield* check;
          const restarted = Context.get(yield* startAssembly, CadAssemblies.CadAssemblies);
          assert.strictEqual((yield* restarted.readModel({ threadId })).modelId, expected);
          const resumed = restarted.status({ threadId });
          assert.isTrue(Option.getOrThrow(yield* Stream.runHead(resumed))!.robot?.isUnconfirmed);
          initial = shape(0.361);
          const main = yield* Deferred.make<void>();
          saving = Deferred.await(main);
          yield* restarted.sync({ threadId });
          const loading = Option.getOrThrow(yield* Stream.runHead(resumed))!;
          yield* Deferred.succeed(main, undefined);
          assert.isTrue(loading.isLoading);
          assert.notStrictEqual(loading.ref.microversionId, before.ref.microversionId);
          assert.strictEqual(loading.robot?.modelId, expected);
          assert.isFalse(loading.robot?.isWhole);
          assert.isTrue(loading.robot?.isUnconfirmed);
          const final = Option.getOrThrow(
            yield* resumed.pipe(
              Stream.filter((s) => s?.isLoading === false),
              Stream.runHead,
            ),
          )!.robot!;
          assert.isTrue(final.isWhole);
          assert.isUndefined(final.isUnconfirmed);
          assert.notStrictEqual(final.modelId, before.robot!.modelId);
          return;
        }
        const first = yield* world.landed.pipe(Effect.timeout("3 seconds"));
        assert.strictEqual(first.state._tag, "merged");
        // The size receipt identifies the verified branch before the model check.
        assert.isDefined(first.checkedBranch);
        assert.isUndefined(first.checkedModelId);
        const atReceipt = Option.getOrThrow(yield* Stream.runHead(status))!.robot;
        yield* world.refreshed;
        world.changeVariable("width", "42 mm");
        const next = yield* world.sendAll;
        assert.notStrictEqual(next.batchId, first.batchId);
        assert.strictEqual(atReceipt?.modelId, expected);
        yield* check;
        yield* Deferred.succeed(release, undefined);
        yield* finishDrawing;
        yield* world.rested;
        yield* check;
      }),
    plate,
    (onshape) => {
      withSizes(onshape);
      onshape.addAssembly({ name: "Robot", copies: [] });
      onshape.editRobot(onshape.mainId, ROBOT, () => [copyOf("Base", "Boss", 0)]);
    },
  );
}

// A quick Send can publish its receipt while only a local picture exists. A
// withdrawn result or a later edit must never stand in for the merged drawing.
for (const mode of ["current", "feature", "withdrawn", "newer", "missing"] as const) {
  scenario(`quick Send stores the local picture before confirmation: ${mode}`, (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.before = NOT_HERE;
      const built = () =>
        world.built(
          false,
          mode === "withdrawn"
            ? undefined
            : {
                ...(mode === "current" && { level: "probable" as const }),
                ...(mode === "missing" && { missesParts: true }),
                modelId: "local",
                made: [{ partId: "one", name: "Plate", syncedPartId: "original" }],
                doubtful: [],
                features: [],
                leftOut: [],
              },
        );
      yield* built();
      if (mode === "newer")
        world.onshape.interfere({
          on: isMerge,
          after: Effect.suspend(() => {
            world.change(setValue("Fillet", "radius", "9 mm"));
            return built();
          }),
        });
      yield* world.sendAll;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      assert.deepEqual(
        world.placing.sentPictures,
        mode === "current" || mode === "feature" ? ["local"] : [],
      );
    }),
  );
}

// A part deleted by its position. D1 a second part goes too, D2 another one goes instead, D3 none does and the user
// is asked all the same, D4 missing answers pass as clean, D5 more calls, D6 no merge any more, D7 new ids count as
// gone, D8 one with a new id is really gone, D9 an edited deletion, D10 edits after the click, D11 all of main's parts
// survive and a new one does not, D12 a part missing in our drawing hides a lost one, D13 there is a list but no shape.

const deleteBlock = (point: string) =>
  feature("deletePart1", "deleteBodies", "Delete Block middle", [
    {
      btType: "BTMParameterQueryList-148",
      parameterId: "entities",
      queries: [
        {
          btType: "BTMIndividualQuery-138",
          queryString: `query=qClosestTo(qBodyType(qCreatedBy(makeId("Boss"), EntityType.BODY), BodyType.SOLID), vector(${point
            .split(", ")
            .map((n) => Number(n).toFixed(5))
            .join(", ")}) * millimeter);`,
        },
      ],
    },
  ]);
const deletesMiddle = addLast(deleteBlock("25, 5, 5"));
const range = (count: number, name: string) => Array.from({ length: count }, (_, i) => name + i);
const THREE = ["left", "middle", "right"];
/** What Onshape lists before and after, null when it does not answer. Each list is asked for once. */
const listed = (
  world: World,
  before: ReadonlyArray<string> | null,
  after: ReadonlyArray<string> | null,
  /** Only the lists of this tab. */
  tab = "",
) => {
  const isOfMain = ({ path }: OnshapeCall) => path.includes(world.onshape.main().microversion);
  for (const [isMain, ids] of [
    [true, before],
    [false, after],
  ] as const)
    world.onshape.interfere({
      on: (call) => listsParts(call) && call.path.includes(tab) && isOfMain(call) === isMain,
      answer: ({ path }) =>
        ids === null
          ? { status: 404, body: [] }
          : {
              status: 200,
              body: ids.map((partId) => ({
                partId,
                name: `Block ${partId}`,
                partIdentity: `identity of ${partId}`,
                bodyType: partId.startsWith("curve")
                  ? "wire"
                  : partId.startsWith("sheet")
                    ? "sheet"
                    : "solid",
                configurationId: "",
                microversionId: path.split("/")[5]!,
                elementId: path.split("/")[7]!,
              })),
            },
    });
};
/** The local drawing of the draft as it is now. `made` names the parts built here, with the synced id if known. */
const drawsHere = Effect.fnUntraced(function* (
  world: World,
  parts: ReadonlyArray<string>,
  made: Readonly<Record<string, string | null>> = {},
  missesParts = false,
) {
  const modelId = `drawing of ${world.draft().revision}`;
  world.comparing.drawnParts[modelId] = parts;
  world.comparing.check = { _tag: "not-compared", reason: "not-built-here" };
  yield* world.built(false, {
    modelId,
    features: [],
    made: Object.entries(made).map(([partId, syncedPartId]) => ({
      partId,
      name: partId,
      ...(syncedPartId !== null && { syncedPartId }),
    })),
    doubtful: [],
    leftOut: [],
    ...(missesParts && { missesParts: true }),
  });
});

// S: a part is still in Onshape although the user deleted it. S1 nobody says so and it is merged, S2 a deletion that
// worked is asked about, S3 it is said of the wrong one of two, S4 another Part Studio or a restart loses it, S5 an id
// that only looks right, S6 another call to Onshape.
const importedBlocks = [feature("Boss", "importDerived", "Blocks", [])];
const withMirror = [
  ...importedBlocks,
  feature("mirror1", "mirror", "Mirror", []),
  feature("cleanup1", "deleteBodies", "Cleanup", []),
];
const shapeOf = (copies: ReadonlyArray<string> = []) =>
  writeModelFile(
    [...THREE, ...copies].map((id, i) => ({
      ...strip(id, [i / 5, i / 5 + 0.1]),
      name: `Block ${id}`,
    })),
    new Map(),
    {
      partColors: {},
      faceFeatureIds: {},
      solidParts: Object.fromEntries([...THREE, ...copies].map((id) => [id, true])),
      bodyQueries: { solids: [...THREE, ...copies], createdBy: { Boss: THREE, mirror1: copies } },
    },
  );
/** The deletion that the agent's tool writes for this part. */
const toolDeletes = (part: string, featureId = "deletePart1", file = shapeOf()) =>
  addLast(
    feature(featureId, "deleteBodies", `Delete Block ${part}`, [
      {
        btType: "BTMParameterQueryList-148",
        parameterId: "entities",
        queries: [
          {
            btType: "BTMIndividualQuery-138",
            queryString: `query=${deletionPicks(file, importedBlocks, [part])[0]!.query};`,
          },
        ],
      },
    ]),
  );
for (const [title, change, drawn, after, left] of [
  ["the only one", toolDeletes("middle"), ["left", "right"], THREE, "middle"],
  [
    "one of two",
    all(toolDeletes("middle"), toolDeletes("right", "deletePart2")),
    ["left"],
    ["left", "right"],
    "right",
  ],
] as const)
  for (const isMirrored of [false, true])
    scenario(
      `one click: S1 S3 a deleted part that Onshape keeps, ${title}, is asked about (un-mirrored: ${isMirrored})`,
      (world) =>
        Effect.gen(function* () {
          const copies = isMirrored ? ["copy0", "copy1"] : [];
          world.comparing.synced = shapeOf(copies);
          world.change(all(remove("mirror1"), remove("cleanup1"), change));
          yield* drawsHere(world, drawn);
          listed(world, [...THREE, ...copies], after);
          yield* world.sendAll;
          const { state, plan } = yield* waits(world, "ready-to-merge", "feature");
          if (state._tag !== "ready-to-merge") return assert.fail(describeState(state));
          const [problem, ...others] = state.problems;
          assert.deepEqual(others, []);
          assert.deepInclude(problem, {
            name: `Delete Block ${left}`,
            status: "WARNING",
            reason: "The part is still there in Onshape.",
            brokenBefore: false,
            operationIndex: plan.operations.findIndex(
              (one) => "feature" in one && one.feature.name === `Delete Block ${left}`,
            ),
          });
          // S6
          assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
          yield* world.restart;
          assert.deepEqual((yield* world.rested).state, state);
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
        }),
      isMirrored ? withMirror : importedBlocks,
    );

for (const isMirrored of [false, true])
  scenario(
    `one click: S2 deletions that worked are merged without a question (un-mirrored: ${isMirrored})`,
    (world) =>
      Effect.gen(function* () {
        const copies = isMirrored ? ["copy0", "copy1"] : [];
        world.comparing.synced = shapeOf(copies);
        world.change(
          all(
            remove("mirror1"),
            remove("cleanup1"),
            toolDeletes("middle"),
            toolDeletes("right", "deletePart2"),
          ),
        );
        yield* drawsHere(world, ["left"]);
        listed(world, [...THREE, ...copies], ["left"]);
        yield* world.sendAll;
        const { state } = yield* world.rested;
        assert.strictEqual(state._tag, "merged", describeState(state));
      }),
    isMirrored ? withMirror : importedBlocks,
  );

// S7: Onshape has already checked the draft when the user clicks, and the Send takes that over.
for (const isMirrored of [false, true])
  for (const [title, after, restarts] of [
    ["stays", THREE, false],
    ["stays, after a restart", THREE, true],
    ["is gone", ["left", "right"], false],
    ["is gone, after a restart", ["left", "right"], true],
  ] as const)
    scenario(
      `one click: S7 checked before the click, the deleted part ${title} (un-mirrored: ${isMirrored})`,
      (world) =>
        Effect.gen(function* () {
          const copies = isMirrored ? ["copy0", "copy1"] : [];
          world.comparing.synced = shapeOf(copies);
          world.change(all(remove("mirror1"), remove("cleanup1"), toolDeletes("middle")));
          world.comparing.drawnParts.bodies = ["left", "right"];
          world.comparing.check = NOT_HERE;
          yield* world.built(false, {
            modelId: "bodies",
            features: [],
            made: [],
            doubtful: [],
            leftOut: [],
            bodyPreview: true,
          });
          listed(world, [...THREE, ...copies], after);
          assert.strictEqual((yield* previewed(world))._tag, "ready");
          if (restarts) yield* world.restart;
          // Each list is only answered once.
          listed(world, [...THREE, ...copies], after);
          yield* world.sendAll;
          const { state } = yield* world.rested;
          if (!restarts) assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
          const expected = after === THREE ? "ready-to-merge" : "merged";
          assert.strictEqual(state._tag, expected, describeState(state));
        }),
      isMirrored ? withMirror : importedBlocks,
    );

// S5: then nobody knows for certain which part was meant.
for (const [title, change, isShapeThere] of [
  ["another feature changed as well", setValue("moved1", "distance", "9 mm"), true],
  ["the shape of the last sync is gone", all(), false],
] as const)
  scenario(
    `one click: S5 nothing is said about a deleted part when ${title}`,
    (world) =>
      Effect.gen(function* () {
        world.comparing.synced = isShapeThere ? shapeOf() : null;
        world.change(all(change, toolDeletes("middle")));
        yield* drawsHere(world, ["left", "right"]);
        listed(world, THREE, THREE);
        yield* world.sendAll;
        const { state } = yield* world.rested;
        assert.strictEqual(state._tag, "merged", describeState(state));
      }),
    [...importedBlocks, feature("moved1", "transform", "Moved", [quantity("distance", "5 mm")])],
  );

scenario(
  "document Send: S4 it is said of which Part Studio the part is that stays",
  (world) =>
    Effect.gen(function* () {
      world.comparing.synced = shapeOf();
      world.comparing.check = NOT_HERE;
      world.change(addLast(feature("note1", "transform", "Note", [])));
      world.editOther(SIDE, toolDeletes("middle"));
      listed(world, THREE, THREE, SIDE);
      yield* world.sendAll;
      const { state } = yield* world.rested;
      if (state._tag !== "ready-to-merge") return assert.fail(describeState(state));
      assert.deepEqual(
        state.problems.map(({ name, reason }) => [name, reason]),
        [["Arm / Delete Block middle", "The part is still there in Onshape."]],
      );
    }),
  importedBlocks,
);

for (const [title, after, gone] of [
  ["D1 a second part is gone", ["left"], ["Block right"]],
  ["D2 another part is gone instead", ["left", "middle"], ["Block right"]],
] as const)
  scenario(`one click: ${title}, so the user decides`, (world) =>
    Effect.gen(function* () {
      const otherPartsGone = { names: gone, uncheckedCount: 0 };
      world.change(deletesMiddle);
      yield* drawsHere(world, ["left", "right"]);
      listed(world, THREE, after);
      yield* world.sendAll;
      const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
      assert.deepInclude(state, { otherPartsGone });
      // D5: the assemblies need both lists as well.
      assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
      yield* world.restart;
      assert.deepInclude((yield* world.rested).state, { otherPartsGone });
      // D6
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
    }),
  );

for (const same of [false, true])
  scenario(
    "one click: handwritten deletion requires confirmation even when " +
      (same ? "geometry matches" : "lists agree"),
    (world) =>
      Effect.gen(function* () {
        world.change(
          addLast({ ...deleteBlock("25, 5, 5"), featureId: OnshapeFeatureId.make("personalPick") }),
        );
        yield* drawsHere(world, ["left", "right"]);
        if (same) world.comparing.check = { _tag: "same" };
        listed(world, THREE, ["left", "right"]);
        yield* world.sendAll;
        const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
        assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: null } });
      }),
  );

const mirrored = [...range(8, "mirrored"), ...range(3, "own"), "curve"];
const own = range(3, "own");
const unmirrored = (count: number) => range(count, "restored:");
const asMade = (parts: ReadonlyArray<string>) =>
  Object.fromEntries(parts.map((id) => [id, null] as const));

// Equal counts can hide a different copy being deleted on the branch.
scenario(
  "one click: an unchecked deletion cannot confirm matching numbers of restored copies",
  (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      const modelId = "unchecked";
      world.comparing.drawnParts[modelId] = ["restored:1"];
      world.comparing.check = { _tag: "not-compared", reason: "not-built-here" };
      yield* world.built(
        false,
        {
          modelId,
          features: [],
          made: [{ partId: "restored:1", name: "Copy" }],
          doubtful: [],
          leftOut: [],
          bodyPreview: true,
        },
        {
          source: world.draft().manifest!.source,
          features: [
            { featureId: OnshapeFeatureId.make("deletePart1"), drawn: true, unchecked: true },
          ],
          sizes: [],
        },
      );
      listed(world, ["mirror0", "mirror1"], ["restored:0"]);
      yield* world.sendAll;
      const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
      assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: null } });
    }),
);

for (const [title, before, shown, made, after] of [
  ["only the picked part is gone", THREE, ["left", "right"], {}, ["left", "right"]],
  [
    "a mirror is taken away and one of 8 restored parts is deleted",
    mirrored,
    [...unmirrored(7), ...own],
    asMade(unmirrored(7)),
    [...range(7, "new"), ...own],
  ],
  [
    "a mirror is taken away and the parts come back under the ids main had",
    mirrored,
    [...unmirrored(7), ...own],
    asMade(unmirrored(7)),
    [...range(7, "mirrored"), ...own],
  ],
  [
    "a pattern gets another copy and all copies get new ids",
    ["seed", "copy0", "copy1", "other"],
    ["seed", "built0", "built1", "built2"],
    asMade(["built0", "built1", "built2"]),
    ["seed", "new0", "new1", "new2"],
  ],
  [
    "a part is resized and keeps or changes its id",
    ["plate0", "plate1", "lug"],
    ["built0", "built1"],
    { built0: "plate0", built1: "plate1" },
    ["plate0", "new"],
  ],
] as const)
  scenario(`one click: D3 D7 ${title}, so it is merged`, (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      yield* drawsHere(world, shown, made);
      listed(world, before, after);
      yield* world.sendAll;
      const { state, agreed } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      assert.deepEqual(agreed, { isShapeUnsure: true });
      assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
    }),
  );

scenario("one click: D8 parts missing among those with new ids are counted, not named", (world) =>
  Effect.gen(function* () {
    world.change(deletesMiddle);
    yield* drawsHere(world, [...unmirrored(7), ...own], asMade(unmirrored(7)));
    listed(world, mirrored, [...range(5, "new"), ...own]);
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
    assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: 2 } });
  }),
);

for (const [title, before, shown, made, after] of [
  [
    "D11 main's parts are all there but a new copy is not",
    ["left"],
    ["left", "copy"],
    { copy: null },
    ["left"],
  ],
  [
    "D12 a restored part that is not drawn here does not make up for a lost one",
    THREE,
    ["left", "right"],
    {},
    ["left", "restored"],
  ],
  [
    "D8 a new id can be of the resized part or of the new copy",
    ["plate", "lug"],
    ["built", "copy"],
    { built: "plate", copy: null },
    ["newPlate"],
  ],
] as const)
  scenario(`one click: ${title}, so the user decides`, (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      yield* drawsHere(world, shown, made, title.startsWith("D12"));
      // Known before there is a shape, which lets a merge go on early.
      world.comparing.before = { _tag: "not-compared", reason: "not-built-here" };
      listed(world, before, after);
      yield* world.sendAll;
      const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
      assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: 1 } });
      assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
    }),
  );

scenario("one click: D3 D12 a drawing that misses a part is no reason to ask by itself", (world) =>
  Effect.gen(function* () {
    world.change(deletesMiddle);
    yield* drawsHere(world, [...unmirrored(7), ...own], asMade(unmirrored(7)), true);
    listed(world, mirrored, [...range(7, "new"), ...own]);
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
  }),
);

for (const [title, after] of [
  ["one of main's parts is deleted", ["left", "right"]],
  ["a part that is new in this send is deleted", THREE],
] as const)
  scenario(`one click: D13 the lists are enough without a shape when ${title}`, (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      yield* drawsHere(world, after);
      listed(world, THREE, after);
      world.breakModels("fail");
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
      // Only a part that main had can be missing in an assembly.
      assert.strictEqual(world.onshape.calls.some(isTabsRead), after !== THREE);
    }),
  );

scenario("one click: D4 without a drawing the branch is not asked for its parts again", (world) =>
  Effect.gen(function* () {
    world.change(deletesMiddle);
    world.onshape.interfere({ on: isFaces, answer: { status: 500, body: {} } });
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
    assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: null } });
    const { checkedBranch } = Option.getOrThrow(Option.fromNullOr(yield* world.read));
    assert.isAtMost(
      world.onshape.calls.filter((call) => listsParts(call) && call.path.includes(checkedBranch!))
        .length,
      1,
    );
  }),
);

for (const [title, edited] of [
  ["edited", { ...deleteBlock("45, 5, 5") }],
  ["switched on again", { ...deleteBlock("25, 5, 5"), suppressed: false }],
] as const)
  scenario(
    `one click: D9 a deletion that was there before and is ${title} counts too`,
    (world) =>
      Effect.gen(function* () {
        world.change((features) =>
          features.map((one) => (one.featureId === "deletePart1" ? edited : one)),
        );
        yield* drawsHere(world, ["left", "right"]);
        listed(world, THREE, ["left"]);
        yield* world.sendAll;
        const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
        assert.deepInclude(state, {
          otherPartsGone: { names: ["Block right"], uncheckedCount: 0 },
        });
      }),
    [...plate, { ...deleteBlock("25, 5, 5"), suppressed: title !== "edited" }],
  );

scenario("one click: D10 edits after the click do not change what was sent", (world) =>
  Effect.gen(function* () {
    world.change(deletesMiddle);
    yield* drawsHere(world, ["left", "right"]);
    listed(world, THREE, ["left", "right"]);
    world.onshape.interfere({
      on: isAdd,
      after: Effect.gen(function* () {
        world.change(wider);
        yield* drawsHere(world, ["left", "right", "later"]);
      }),
    });
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
  }),
);

for (const [title, isDrawn, before, after] of [
  ["a drawing", false, THREE, ["left", "right"]],
  ["main's parts", true, null, ["left", "right"]],
  ["the branch's parts", true, THREE, null],
] as const)
  scenario(`one click: D4 without ${title}, nobody can tell, so the user decides`, (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      if (isDrawn) yield* drawsHere(world, ["left", "right"]);
      else world.comparing.check = { _tag: "not-compared", reason: "not-built-here" };
      listed(world, before, after);
      yield* world.sendAll;
      const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
      assert.deepInclude(state, { otherPartsGone: { names: [], uncheckedCount: null } });
    }),
  );

scenario(
  "one click: D3 the shape is as it was drawn here, so the lists are not compared",
  (world) =>
    Effect.gen(function* () {
      world.change(deletesMiddle);
      yield* world.sendAll;
      assert.strictEqual((yield* world.rested).state._tag, "merged");
    }),
);

// A deletion that could not be checked here must show on the card. The comparison is a stand-in in this file. That
// the real one answers `NOT_HERE` when a feature can't be built here is what S2 in CadLocalRebuilds.test.ts says.
for (const isOneClick of [false, true])
  scenario(
    `D14 a new Part Studio with an unchecked deletion is not ready without a doubt (one click: ${isOneClick})`,
    (world) =>
      Effect.gen(function* () {
        world.startPart(deletesMiddle(plate));
        yield* world.setTarget("here");
        world.comparing.check = NOT_HERE;
        listed(world, [], ["left", "right"]);
        yield* isOneClick ? world.sendAll : world.apply;
        const { state } = yield* waits(world, "ready-to-merge", isOneClick ? "parts-gone" : null);
        assert.deepInclude(state, {
          shape: NOT_HERE,
          otherPartsGone: { names: [], uncheckedCount: null },
        });
      }),
    [],
  );

/** Nobody can tell from outside what it does, so it is no deletion by its type. */
const cutter = (depth: string) => ({
  ...feature("cutter1", "cutAway", "Cut away 1", [quantity("depth", depth)]),
  namespace: "d1::v2::e3::m4",
});
scenario(
  "D15 an edited custom feature that takes a part away is not ready without a doubt",
  (world) =>
    Effect.gen(function* () {
      world.change((features) =>
        features.map((one) => (one.featureId === "cutter1" ? cutter("9 mm") : one)),
      );
      world.comparing.check = NOT_HERE;
      listed(world, THREE, ["left", "right"]);
      yield* world.apply;
      const { state } = yield* waits(world, "ready-to-merge");
      assert.deepInclude(state, { shape: NOT_HERE });
    }),
  [...plate, cutter("5 mm")],
);

// D16 a part goes without a deletion that could be told by its type. Only the number of solids counts, because a mirror
// that is taken away gives every part a new id. So one that is lost while another is added is not seen.
const editsCutter = (world: World) => {
  world.change((features) =>
    features.map((one) => (one.featureId === "cutter1" ? cutter("9 mm") : one)),
  );
  world.comparing.check = NOT_HERE;
};
for (const [title, before, after, drawn, gone] of [
  ["is named", THREE, ["left", "right"], null, { names: ["Block middle"], uncheckedCount: 0 }],
  [
    "is named as it is called here",
    THREE,
    ["left", "right"],
    THREE,
    { names: ["Block middle"], uncheckedCount: 0 },
  ],
  [
    "is only counted among new ids",
    THREE,
    ["new1", "new2"],
    null,
    { names: [], uncheckedCount: 1 },
  ],
] as const)
  for (const isKnownBefore of [false, true])
    scenario(
      `one click: D16 a part that a custom feature takes away ${title} (known before: ${isKnownBefore})`,
      (world) =>
        Effect.gen(function* () {
          editsCutter(world);
          if (drawn) yield* drawsHere(world, drawn);
          if (isKnownBefore) world.comparing.before = NOT_HERE;
          listed(world, before, after);
          yield* world.sendAll;
          const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
          assert.deepInclude(state, { shape: NOT_HERE, otherPartsGone: { ...gone, fewer: true } });
          assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
          yield* world.restart;
          assert.deepInclude((yield* world.rested).state, {
            otherPartsGone: { ...gone, fewer: true },
          });
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
        }),
      [...plate, cutter("5 mm")],
    );

scenario("one click: D16 two parts that are joined on purpose are asked about, too", (world) =>
  Effect.gen(function* () {
    world.change(addLast(feature("join1", "booleanBodies", "Join 1", [pick("Boss")])));
    world.comparing.check = NOT_HERE;
    listed(world, THREE, ["left", "middle"]);
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
    assert.deepInclude(state, {
      otherPartsGone: { names: ["Block right"], uncheckedCount: 0, fewer: true },
    });
  }),
);

for (const [title, before, after, drawn] of [
  ["nothing changes", THREE, THREE, null],
  ["all parts get new ids", THREE, ["new1", "new2", "new3"], null],
  ["there is one more", THREE, [...THREE, "new"], null],
  ["only a surface or a curve goes", [...THREE, "sheet", "curve"], THREE, null],
  ["the drawing here lacks the part as well", THREE, ["left", "right"], ["left", "right"]],
  [
    "the drawing here lacks the part as well and shows a surface",
    [...THREE, "sheet"],
    ["left", "right", "sheet"],
    ["left", "right", "sheet"],
  ],
] as const)
  scenario(
    `one click: D16 it is merged when ${title}`,
    (world) =>
      Effect.gen(function* () {
        editsCutter(world);
        if (drawn) yield* drawsHere(world, drawn);
        listed(world, before, after);
        yield* world.sendAll;
        const { state, agreed } = yield* world.rested;
        assert.strictEqual(state._tag, "merged", describeState(state));
        assert.deepEqual(agreed, { isShapeUnsure: true });
        assert.lengthOf(world.onshape.calls.filter(listsParts), 2);
      }),
    [...plate, cutter("5 mm")],
  );

// Without a drawing nobody can tell whether that was the part of the feature that the user took out.
for (const [title, change] of [
  ["deletes", remove("Boss")],
  [
    "suppresses",
    (features) =>
      features.map((one) => (one.featureId === "Boss" ? { ...one, suppressed: true } : one)),
  ],
] satisfies ReadonlyArray<readonly [string, Change]>)
  scenario(`one click: D16 a user who ${title} a feature is not asked about its part`, (world) =>
    Effect.gen(function* () {
      world.change(change);
      world.comparing.check = NOT_HERE;
      listed(world, THREE, ["left", "middle"]);
      yield* world.sendAll;
      const { state, agreed } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      assert.deepEqual(agreed, { isShapeUnsure: true, arePartsUnchecked: true });
    }),
  );

scenario("one click: D16 a drawing tells which part a deleted feature does not explain", (world) =>
  Effect.gen(function* () {
    world.change(remove("Boss"));
    yield* drawsHere(world, ["left", "middle"]);
    listed(world, THREE, ["left"]);
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "parts-gone");
    assert.deepInclude(state, {
      otherPartsGone: { names: ["Block middle"], uncheckedCount: 0, fewer: true },
    });
  }),
);

for (const [title, before, after] of [
  ["main's parts", null, THREE],
  ["the branch's parts", THREE, null],
] as const)
  scenario(
    `one click: D16 without ${title} it is merged, and says that nobody looked for missing parts`,
    (world) =>
      Effect.gen(function* () {
        editsCutter(world);
        listed(world, before, after);
        yield* world.sendAll;
        const { state, agreed } = yield* world.rested;
        assert.strictEqual(state._tag, "merged", describeState(state));
        assert.deepEqual(agreed, { isShapeUnsure: true, arePartsUnchecked: true });
        yield* world.restart;
        assert.deepEqual((yield* world.rested).agreed, agreed);
      }),
    [...plate, cutter("5 mm")],
  );

scenario(
  "one click: Q1 a merge doesn't wait for a shape that nothing can be compared with",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.before = NOT_HERE;
      // Onshape never answers with the shape on the branch.
      world.onshape.interfere({ on: isFaces, before: Effect.never });
      const { heard, through } = yield* follow(world);
      yield* world.sendAll;
      yield* world.landed;
      const { state, agreed } = yield* world.rested;
      assert.strictEqual(state._tag, "merged");
      assert.deepEqual(agreed, { isShapeUnsure: true });
      assert.isNull(world.shape());
      yield* through("merged");
      // The panel is told before it would look for one.
      const isMerging = ({ state }: CadBatch) =>
        state._tag === "ready-to-merge" || state._tag === "merging";
      const merging = heard.filter(isMerging);
      assert.isNotEmpty(merging);
      assert.isTrue(merging.every(({ isUnseen }) => isUnseen === true));
      assert.deepEqual(world.comparing.asked, []);
      const { onshape } = world;
      assert.isFalse(
        onshape.calls.some(
          (call) => isFaces(call) && !call.path.includes(onshape.main().microversion),
        ),
      );
    }),
);

scenario(
  "one click: Q2 a shape that can be compared is waited for, and a different one asks",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.check = differsAt();
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge", "shape-differs");
      assert.isNotNull(world.shape());
    }),
);

scenario(
  "one click: Q3 with a new warning in another tab, the shape is there to look at",
  (world) =>
    Effect.gen(function* () {
      world.onshape.addStudio({
        ...breaksSide,
        status: (tables) => (widthIn(tables) === "50 mm" ? "WARNING" : "OK"),
      });
      world.changeVariable();
      world.comparing.before = NOT_HERE;
      yield* world.sendAll;
      const { state } = yield* waits(world, "ready-to-merge", "other-tabs");
      assert.deepInclude(state, { shape: NOT_HERE });
      assert.isNotNull(world.shape());
    }),
  plate,
  withSizes,
);

scenario(
  "one click: Q4 without a merge that was agreed to, the shape is there to look at",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.before = NOT_HERE;
      yield* world.apply;
      const { state } = yield* waits(world, "ready-to-merge");
      assert.deepInclude(state, { shape: NOT_HERE });
      assert.isNotNull(world.shape());
    }),
);

const isOnBranch =
  (world: World) =>
  ({ path }: OnshapeCall) =>
    !path.includes(world.onshape.main().microversion);
for (const [title, prepare] of [
  ["a part is gone that no assembly has", (world: World) => world.change(remove("Boss"))],
  [
    "Onshape does not list the branch's parts",
    (world: World) => {
      world.change(wider);
      const onBranch = isOnBranch(world);
      world.onshape.interfere({
        on: (call) => listsParts(call) && onBranch(call),
        answer: { status: 500 },
      });
    },
  ],
] as const)
  scenario(`one click: Q8 the merge waits for the shape when ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      prepare(world);
      world.comparing.before = NOT_HERE;
      const reached = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      onshape.interfere({
        on: isFaces,
        before: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(goOn))),
      });
      yield* world.sendAll;
      yield* Deferred.await(reached);
      assert.strictEqual((yield* world.read)!.state._tag, "checking");
      assert.isFalse(onshape.calls.some(isMerge));
      yield* Deferred.succeed(goOn, undefined);
      yield* world.landed;
      assert.lengthOf(world.shapesSaved, 1);
      const lists = onshape.calls.filter(listsParts).map(({ path }) => path);
      assert.strictEqual(
        new Set(lists).size,
        lists.length,
        "nobody asks twice, also not after a refusal",
      );
    }),
  );

scenario(
  "one click: Q9 after Stop the check goes on to its end, with the shape to look at",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      world.comparing.before = NOT_HERE;
      // The user presses Stop while the lists of parts are on their way.
      onshape.interfere({ on: listsParts, before: Effect.asVoid(Effect.orDie(world.stopSend)) });
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge");
      assert.isNotNull(world.shape());
    }),
);

scenario("one click: Q12 Stop right before the merge brings the shape after all", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.comparing.before = NOT_HERE;
    beforeMerge(
      world,
      world.stopSend.pipe(
        Effect.exit,
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      ),
    );
    yield* world.sendAll;
    // It is ready without the shape for a moment, and then once more with it.
    yield* world.latest.pipe(
      Stream.filter((batch) => batch?.state._tag === "ready-to-merge" && world.shape() !== null),
      Stream.runHead,
    );
    const { state } = yield* waits(world, "ready-to-merge");
    assert.deepInclude(state, { shape: NOT_HERE });
    assert.isNotNull(world.shape());
  }),
);

scenario(
  "one click: Q13 a server that ends right before the merge looks again, with the shape",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      world.comparing.before = NOT_HERE;
      const reached = yield* Deferred.make<void>();
      beforeMerge(world, Effect.andThen(Deferred.succeed(reached, undefined), Effect.never));
      yield* world.sendAll;
      yield* Deferred.await(reached);
      yield* world.restart;
      const interrupted = yield* waits(world, "interrupted");
      assert.notProperty(interrupted, "agreed");
      assert.strictEqual(yield* reasonOf(world.continueSend(interrupted.batchId)), "batch-changed");
      yield* world.apply;
      yield* waits(world, "ready-to-merge");
      assert.isNotNull(world.shape());
      assert.isFalse(onshape.calls.some(isMerge));
    }),
);

scenario("one click: Q14 a merge that never arrived leaves the user with the shape", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    world.comparing.before = NOT_HERE;
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "interrupted");
    assert.isNull(world.shape());
    // "Check what happened"
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    assert.isNotNull(world.shape());
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.lengthOf(
      onshape.main().history.filter(({ description }) => /[Mm]erge/.test(description)),
      1,
    );
  }),
);

scenario(
  "one click: Q15 a preview that can suddenly compare is not passed over, however slow the parts are",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.before = NOT_HERE;
      world.comparing.check = differsAt();
      const onBranch = isOnBranch(world);
      const asked = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: (call) => listsParts(call) && onBranch(call),
        before: Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(released)),
      });
      yield* world.sendAll;
      yield* Deferred.await(asked);
      // Another window brings what the preview lacked, while that list is on its way.
      world.comparing.before = null;
      yield* TestClock.adjust("11 seconds");
      yield* Deferred.succeed(released, undefined);
      yield* waits(world, "ready-to-merge", "shape-differs");
      assert.isNotNull(world.shape());
      const [{ onshape }] = world.comparing.asked as [(typeof world.comparing.asked)[number]];
      assert.isNotEmpty(onshape.partIds, "the list came late, not never");
    }).pipe(Effect.provide(TestClock.layer())),
);

scenario(
  "one click: Q10 each list of parts is asked for once, however the check goes on",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.comparing.before = NOT_HERE;
      for (const change of [wider, remove("Boss")]) {
        world.change(change);
        const before = onshape.calls.length;
        yield* world.sendAll;
        yield* world.landed;
        const asked = onshape.calls.slice(before).filter(listsParts);
        assert.strictEqual(new Set(asked.map(({ path }) => path)).size, asked.length);
        yield* world.refreshed;
      }
    }),
);

scenario(
  "one click: Q11 an assembly is looked at as it is in the versions that are compared",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addAssembly(twoSpacers);
      world.change(remove("Boss"));
      const { microversion } = onshape.main();
      yield* world.sendAll;
      const { checkedBranch } = yield* waits(world, "ready-to-merge", "assembly");
      const looks = onshape.calls.filter(isAssemblyRead).map(({ path }) => path);
      assert.isNotEmpty(looks);
      assert.isTrue(
        looks.every(
          (path) => path.includes(`/m/${checkedBranch}/`) || path.includes(`/m/${microversion}/`),
        ),
        looks.join(),
      );
    }),
);

scenario(
  "one click: Q5 a part that an assembly would lose still asks, with the shape there",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addAssembly(twoSpacers);
      world.change(remove("Boss"));
      world.comparing.before = NOT_HERE;
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge", "assembly");
      assert.isNotNull(world.shape());
    }),
);

scenario(
  "Q6 who uses the table is asked for while Onshape still builds the features",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
      world.changeVariable();
      const asked = yield* Deferred.make<void>();
      onshape.interfere({
        on: ({ path }) => path.includes(SIDE) && path.endsWith("/variables"),
        before: Effect.asVoid(Deferred.succeed(asked, undefined)),
      });
      // The branch's own features come only once that was asked for.
      onshape.interfere({
        on: ({ path }) => !path.includes(SIDE) && path.endsWith("/features"),
        before: Deferred.await(asked),
      });
      yield* world.apply;
      assert.strictEqual((yield* world.settled).state._tag, "ready-to-merge");
    }),
  plate,
  withSizes,
);

scenario("Q7 somebody's change while the features are read still stops the send", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    world.comparing.before = NOT_HERE;
    onshape.interfere({
      on: ({ path }) => path.endsWith("/features") && !path.includes(onshape.mainId),
      before: Effect.sync(() =>
        onshape.edit(onshape.branches()[0]!.id, "Somebody", setValue("Fillet", "radius", "9 mm")),
      ),
    });
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "failed", describeState(state));
    assert.isFalse(onshape.calls.some(isMerge));
    assert.isNull(world.shape());
  }),
);

placing("one click: S1 a part that was moved after the click is not merged", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    world.comparing.meanwhile = Effect.sync(() => {
      const [one] = world.placing.parts;
      world.placing.parts = [{ ...one!, place: placedAt("Moved", ofDraft, 0.5).place }];
      world.placing.revision += 1;
    });
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "places-changed");
    // Nothing else is a reason to wait.
    assert.isNull(
      state._tag === "ready-to-merge"
        ? whyAsk((yield* world.read)!.plan, state, NOTHING_ELSE)
        : "?",
    );
    assert.deepEqual(world.robotInMain(), untouched);
  }),
);

scenario("one click: S1 edits made after the click are not in it", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.comparing.meanwhile = Effect.sync(() =>
      world.change(setValue("Fillet", "radius", "9 mm")),
    );
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, wider(plate)));
    assert.isTrue(
      sameFeatureJson(world.draft().workingFeatures, setValue("Fillet", "radius", "9 mm")(plate)),
    );
  }),
);

for (const [title, times, state] of [
  ["once is checked again and merged", 1, "merged"],
  ["twice waits for the user", 2, "ready-to-merge"],
] as const)
  scenario(`one click: S5 a main that moves after the check ${title}`, (world) =>
    Effect.gen(function* () {
      const { onshape, comparing } = world;
      world.change(wider);
      let moved = 0;
      const move = () =>
        beforeMerge(
          world,
          Effect.sync(() => {
            moved += 1;
            onshape.edit(onshape.mainId, `another tab, ${moved}`, (features) => features);
            if (moved < times) move();
          }),
        );
      move();
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.strictEqual(batch.state._tag, state, describeState(batch.state));
      assert.strictEqual(moved, times);
      assert.lengthOf(onshape.calls.filter(isMerge), state === "merged" ? 1 : 0);
      if (state !== "merged")
        assert.deepEqual(batch.asks, { reason: "main-keeps-moving", names: [] });
      assert.isAbove(comparing.asked.length, times);
    }),
  );

scenario("one click: S5 a teammate's change of the same thing is for the user", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    const { onshape } = world;
    onshape.edit(onshape.mainId, "radius to 6 mm", setValue("Fillet", "radius", "6 mm"));
    yield* world.sendAll;
    yield* waits(world, "conflicted");
  }),
);

scenario(
  "one click: S5 a teammate's other change in the same part is for the user to see",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      const { onshape } = world;
      onshape.edit(
        onshape.mainId,
        "adds one",
        addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")),
      );
      yield* world.sendAll;
      const { asks } = yield* waits(world, "ready-to-merge", "others-changed");
      assert.deepEqual(asks?.names, ["Theirs"]);
    }),
);

scenario("one click: S6 S11 after a restart nothing is merged by itself", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    yield* world.apply;
    yield* world.settled;
    // It ended between the check and the merge.
    const saved = JSON.parse(NodeFS.readFileSync(world.file, "utf8"));
    NodeFS.writeFileSync(
      world.file,
      JSON.stringify({ ...saved, agreed: { yesId: "earlier", rebuilds: 0 } }),
    );
    yield* world.restart;
    yield* waits(world, "ready-to-merge");
    // Or in the middle of the check. Going on is another click, here one for a branch first.
    yield* world.discard;
    const held = yield* Deferred.make<void>();
    world.comparing.meanwhile = Effect.andThen(Deferred.succeed(held, undefined), Effect.never);
    yield* world.sendAll;
    yield* Deferred.await(held);
    yield* world.restart;
    world.comparing.meanwhile = Effect.void;
    const interrupted = yield* waits(world, "interrupted");
    assert.notProperty(interrupted, "agreed");
    assert.strictEqual(yield* reasonOf(world.continueSend(interrupted.batchId)), "batch-changed");
    yield* world.apply;
    yield* waits(world, "ready-to-merge");
  }),
);

/** Runs `work` between the last look at the branch and the one at main, right before the merge is sent. */
const beforeMerge = (world: World, work: Effect.Effect<void>) => {
  const { onshape } = world;
  const isReady = () =>
    JSON.parse(NodeFS.readFileSync(world.file, "utf8")).batch.state._tag === "ready-to-merge";
  onshape.interfere({
    on: ({ path }) => isReady() && path.includes(`/w/${onshape.mainId}/currentmicroversion`),
    before: work,
  });
};

for (const rename of [false, true])
  scenario(
    `queued send: sends an undo ${rename ? "and a rename " : ""}while the third edit stays local`,
    (world) =>
      Effect.gen(function* () {
        world.keepLaterEdits();
        world.change(wider);
        const held = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        world.comparing.meanwhile = Effect.andThen(
          Deferred.succeed(held, undefined),
          Deferred.await(goOn),
        );
        const { batchId } = yield* world.sendAll;
        yield* Deferred.await(held);
        world.change(() => plate);
        if (rename) world.look(lookOf("Extrude/1+0", { name: "Queued" }));
        yield* world.queueAfter(batchId);
        // Waiting on a live rebuild here lets the next edit revoke the rename.
        assert.strictEqual(world.comparing.bodyReads, 0);
        const later = setValue("Fillet", "radius", "7 mm");
        world.change(later);
        yield* Deferred.succeed(goOn, undefined);
        yield* world.refreshed;
        const second = (yield* world.read)!;
        assert.notStrictEqual(second.batchId, batchId);
        if (rename) assert.strictEqual(second.plan.partLooks?.[0]?.name, "Queued");
        assert.strictEqual(world.comparing.bodyReads, rename ? 1 : 0);
        assert.strictEqual((yield* world.rested).state._tag, "merged");
        yield* world.refreshed;
        assert.lengthOf(world.onshape.calls.filter(isMerge), 2);
        assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, plate));
        assert.isTrue(sameFeatureJson(world.draft().workingFeatures, later(plate)));
      }),
  );

// B also uses the shared table but has no work of its own after Undo. Dropping
// B cannot skip the queued return to 40 mm or send a later change to 60 mm.
tableScenario("queued send: leave a clean user of a shared table after undo", (world) =>
  Effect.gen(function* () {
    world.keepLaterEdits();
    world.changeVariable();
    const held = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    world.comparing.meanwhile = Effect.andThen(
      Deferred.succeed(held, undefined),
      Deferred.await(goOn),
    );
    const { batchId } = yield* world.sendAll;
    yield* Deferred.await(held);
    world.undoVariable();
    world.selectClean(SIDE);
    yield* world.queueAfter(batchId);
    world.selectClean();
    world.changeVariable("width", "60 mm");
    yield* Deferred.succeed(goOn, undefined);
    yield* world.refreshed;
    assert.notStrictEqual((yield* world.read)?.batchId, batchId);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    yield* world.refreshed;
    assert.lengthOf(world.onshape.calls.filter(isMerge), 2);
    assert.strictEqual(sizesIn(world)?.[0], "width 40 mm");
    assert.strictEqual(world.draft().variableChanges[0]?.expression, "60 mm");
  }),
);

// A clean selection is not retained on a switch. Losing it must neither reject a
// second click nor silently drop it on promotion. The dirty tab still has to match.
for (const when of ["first", "second"]) {
  tableScenario(`queued send: leave a clean tab after the ${when} click`, (world) =>
    Effect.gen(function* () {
      world.keepLaterEdits();
      const depth = (mm: number) => setValue("Boss", "depth", mm + " mm");
      world.change(depth(6));
      if (when === "first") world.selectClean(SIDE);
      const held = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      world.comparing.meanwhile = Effect.andThen(
        Deferred.succeed(held, undefined),
        Deferred.await(goOn),
      );
      const { batchId } = yield* world.sendAll;
      yield* Deferred.await(held);
      if (when === "first") world.selectClean();
      world.change(depth(7));
      if (when === "second") world.selectClean(SIDE);
      yield* world.queueAfter(batchId);
      if (when === "second") world.selectClean();
      world.change(depth(8));
      yield* Deferred.succeed(goOn, undefined);
      yield* world.refreshed;
      assert.notStrictEqual((yield* world.read)?.batchId, batchId);
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      yield* world.refreshed;
      assert.lengthOf(world.onshape.calls.filter(isMerge), 2);
      assert.isTrue(sameFeatureJson(world.onshape.main().studio.features, depth(7)(plate)));
      assert.isTrue(sameFeatureJson(world.draft().workingFeatures, depth(8)(plate)));
    }),
  );
}

// The hidden tab can move again before the queued click runs. Neither skipping the
// second merge nor sending the latest draft would honour that click.
tableScenario("queued send: freeze both parts at the second click", (world) =>
  Effect.gen(function* () {
    world.keepLaterEdits();
    world.change(wider);
    world.editOther(SIDE, setValue("Fillet", "radius", "5 mm"));
    const held = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    world.comparing.meanwhile = Effect.andThen(
      Deferred.succeed(held, undefined),
      Deferred.await(goOn),
    );
    const { batchId } = yield* world.sendAll;
    yield* Deferred.await(held);
    world.changeOther(setValue("Fillet", "radius", "6 mm"));
    yield* world.queueAfter(batchId);
    world.changeOther(setValue("Fillet", "radius", "7 mm"));
    yield* Deferred.succeed(goOn, undefined);
    yield* world.refreshed;
    assert.notStrictEqual((yield* world.read)?.batchId, batchId);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    yield* world.refreshed;
    assert.lengthOf(world.onshape.calls.filter(isMerge), 2);
    assert.strictEqual(valueOf(world.onshape.main().tabs[SIDE]?.features[3], "radius"), "6 mm");
    assert.strictEqual(valueOf(world.otherDraft().workingFeatures[3], "radius"), "7 mm");
  }),
);

scenario("queued send: a later manual check cannot revive an unconfirmed queue", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.keepLaterEdits();
    world.change(wider);
    const held = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() =>
        onshape.interfere({
          on: () => true,
          before: Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(goOn)),
          fail: new OnshapeSignedOutError(),
        }),
      ),
    });
    const { batchId } = yield* world.sendAll;
    yield* Deferred.await(held);
    world.change(setValue("Fillet", "radius", "7 mm"));
    yield* world.queueAfter(batchId);
    yield* Deferred.succeed(goOn, undefined);
    yield* world.latest.pipe(
      Stream.filter((batch) => batch?.state._tag === "merged-unverified" && !batch.finishing),
      Stream.runHead,
      Effect.timeout("5 seconds"),
    );
    assert.notProperty(yield* world.read, "queuedRevision");
    assert.strictEqual(yield* reasonOf(world.queueAfter(batchId)), "batch-changed");
    yield* world.merge;
    yield* world.refreshed;
    assert.strictEqual((yield* world.read)?.batchId, batchId);
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
  }),
);

// A second click must be captured before the first check finishes. A stale tab, a
// duplicate, Stop, or a lost check must never create another unattended merge.
for (const end of ["stop", "question"] as const)
  scenario(`queued send: ${end} cancels the next click`, (world) =>
    Effect.gen(function* () {
      world.change(wider);
      const held = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      world.comparing.meanwhile = Effect.andThen(
        Deferred.succeed(held, undefined),
        Deferred.await(goOn),
      );
      const { batchId } = yield* world.sendAll;
      yield* Deferred.await(held);
      const first = world.draft().revision;
      assert.strictEqual(yield* reasonOf(world.queueAfter(batchId)), "draft-changed");
      world.change(setValue("Fillet", "radius", "6 mm"));
      assert.strictEqual(yield* reasonOf(world.queueAfter(batchId, first)), "draft-changed");
      assert.strictEqual(
        yield* reasonOf(world.queueAfter(CadBatchId.make("old"))),
        "batch-changed",
      );
      yield* world.queueAfter(batchId);
      assert.strictEqual((yield* world.read)?.queuedRevision, first + 1);
      world.change(setValue("Fillet", "radius", "7 mm"));
      assert.strictEqual(yield* reasonOf(world.queueAfter(batchId)), "batch-in-progress");
      if (end === "stop") yield* world.stopSend;
      else world.comparing.check = differsAt();
      yield* Deferred.succeed(goOn, undefined);
      const done = yield* world.rested;
      assert.strictEqual(done.state._tag, "ready-to-merge");
      assert.notProperty(done, "queuedRevision");
      assert.isFalse(world.onshape.calls.some(isMerge));
    }),
  );

scenario("one click: S8 Stop takes back the yes, and the check still ends", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    const { microversion } = onshape.main();
    const held = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    world.comparing.meanwhile = Effect.andThen(
      Deferred.succeed(held, undefined),
      Deferred.await(goOn),
    );
    yield* world.sendAll;
    yield* Deferred.await(held);
    // Others can have worked on the branch, so it stays.
    const [branch] = onshape.branches();
    assert.notProperty(yield* world.stopSend, "agreed");
    assert.deepEqual(onshape.branches(), [branch]);
    yield* Deferred.succeed(goOn, undefined);
    yield* waits(world, "ready-to-merge");
    assert.strictEqual(onshape.main().microversion, microversion);
    // Then it is as after any check: the user decides.
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.strictEqual(yield* reasonOf(world.stopSend), "batch-not-ready");
  }),
);

scenario("one click: a failed save after Stop cannot offer to continue the merge", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    const held = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    world.comparing.meanwhile = Effect.andThen(
      Deferred.succeed(held, undefined),
      Deferred.await(goOn),
    );
    yield* world.sendAll;
    yield* Deferred.await(held);
    yield* world.stopSend;
    const failed = yield* world.failSavesAfter(0);
    yield* Deferred.succeed(goOn, undefined);
    yield* failed;
    const interrupted = yield* waits(world, "interrupted");
    assert.notProperty(interrupted, "agreed");
    yield* world.allowSaves;
    assert.strictEqual(yield* reasonOf(world.continueSend(interrupted.batchId)), "batch-changed");
  }),
);

scenario("one click: S8 Stop right before the merge is not too late", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    const stopped = yield* Deferred.make<Exit.Exit<CadBatch, unknown>>();
    // Stop waits for the lock that the merge holds, so nobody waits for its answer here.
    beforeMerge(
      world,
      Effect.exit(world.stopSend).pipe(
        Effect.flatMap((exit) => Deferred.succeed(stopped, exit)),
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      ),
    );
    yield* world.sendAll;
    assert.isTrue(Exit.isSuccess(yield* Deferred.await(stopped)));
    yield* waits(world, "ready-to-merge");
  }),
);

placing("one click: S1 a part that moves right before the merge is not merged", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    beforeMerge(
      world,
      Effect.sync(() => {
        const [one] = world.placing.parts;
        world.placing.parts = [{ ...one!, place: placedAt("Moved", ofDraft, 0.5).place }];
      }),
    );
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "places-changed");
    assert.deepEqual(world.robotInMain(), untouched);
    assert.deepEqual(world.placing.movedTooLate, []);
  }),
);

scenario("one click: S2 writes that nobody can tell from others' are for the user", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.onshape.keepVersionsQuiet();
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "branch");
  }),
);

for (const what of ["a name", "new parts"] as const)
  placing(`one click: S2 ${what} after such writes do not prove them`, (world) =>
    Effect.gen(function* () {
      world.change((features) => wider(addBrace(features)));
      if (what === "a name") world.look(lookOf("new-brace", { name: "Tower brace" }));
      else yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
      // The history ends one entry too early once, right after the features. From then on it is whole.
      const { onshape } = world;
      onshape.interfere({
        on: isHistoryRead,
        answer: () => ({ status: 200, body: onshape.branches()[0]!.history.slice(0, 1) }),
      });
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.notStrictEqual(state._tag, "merged");
      assert.isFalse(world.onshape.calls.some(isMerge));
      // Somebody else can have taken a part away since they were listed.
      assert.isTrue(onshape.calls.some(isTabsRead));
    }),
  );

scenario("one click: a new part with a name goes in", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    world.look(lookOf("new-brace", { name: "Tower brace" }));
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", JSON.stringify(state));
  }),
);

const onFace = [
  ...plate,
  feature("Drawn", "newSketch", "On a face", [
    { parameterId: "projected", queries: [{ queryString: "", deterministicIds: [] }] },
    quantity("size", "5 mm"),
  ]),
];
/** A teammate picks an edge for the sketch, in the same tab as Weaver's own writes. */
const pickEdge = ({ onshape }: World) =>
  Effect.sync(() =>
    onshape
      .branches()
      .forEach(({ id }) =>
        onshape.edit(
          id,
          "picks an edge",
          changeFeature("On a face", '"deterministicIds":[]', '"deterministicIds":["JX"]'),
        ),
      ),
  );

scenario(
  "one click: S2 a gap in the history proves nothing",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change((features) => addBrace(wider(features)));
      // Between the two writes, and the history leaves just that out.
      let writes = 0;
      onshape.interfere({
        on: (call) => (isUpdate(call) || isAdd(call)) && (writes += 1) === 2,
        before: pickEdge(world),
      });
      onshape.interfere({
        on: isHistoryRead,
        answer: () => {
          const [last, _theirs, ...others] = onshape.branches()[0]!.history;
          return { status: 200, body: [last, ...others] };
        },
      });
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.strictEqual(writes, 2);
      assert.notStrictEqual(state._tag, "merged");
      assert.isFalse(onshape.calls.some(isMerge));
    }),
  onFace,
);

scenario(
  "one click: S2 a doubt about the branch is said, not what others did in main",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      onshape.edit(
        onshape.mainId,
        "adds one",
        addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")),
      );
      onshape.interfere({ on: isUpdate, before: pickEdge(world) });
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.isFalse(onshape.calls.some(isMerge));
      if (batch.state._tag === "ready-to-merge") assert.strictEqual(batch.asks?.reason, "branch");
    }),
  onFace,
);

scenario("one click: a reason is gone with the next check", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    onshape.edit(
      onshape.mainId,
      "adds one",
      addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")),
    );
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "others-changed");
    onshape.interfere({ on: isMerge, fail: new OnshapeSignedOutError() });
    yield* world.merge;
    assert.strictEqual((yield* world.settled).state._tag, "failed");
    yield* world.apply;
    const batch = yield* world.settled;
    assert.strictEqual(batch.state._tag, "ready-to-merge", describeState(batch.state));
    assert.notProperty(batch, "asks");
  }),
);

scenario(
  "one click: S2 a teammate's write in the same tab of the branch is not taken for Weaver's",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      onshape.interfere({
        on: isUpdate,
        before: Effect.sync(() =>
          onshape
            .branches()
            .forEach(({ id }) =>
              onshape.edit(
                id,
                "picks an edge",
                changeFeature("On a face", '"deterministicIds":[]', '"deterministicIds":["JX"]'),
              ),
            ),
        ),
      });
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.notStrictEqual(state._tag, "merged");
      assert.isFalse(onshape.calls.some(isMerge));
    }),
  onFace,
);

scenario("one click: S5 a sync in the very click does not count as seen by the user", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.look(lookOf("Extrude/1+0", { name: "Mine" }));
    yield* world.updateApp;
    onshape.edit(onshape.mainId, "in another tab", (features) => features);
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "same-look");
  }),
);

placing("one click: S8 Stop from another window ends a send that goes on again", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    world.onshape.interfere({ on: isCreateBranch, lose: "request" });
    yield* world.sendAll;
    yield* waits(world, "interrupted");
    // Both clicks at once: the second one waits until the first has begun.
    const held = yield* Deferred.make<void>();
    world.comparing.meanwhile = Deferred.await(held);
    const [, stopped] = yield* Effect.all([world.sendAll, world.stopSend], {
      concurrency: "unbounded",
    });
    assert.notProperty(stopped, "agreed");
    yield* Deferred.succeed(held, undefined);
    yield* waits(world, "ready-to-merge");
    assert.deepEqual(world.robotInMain(), untouched);
    // A new click on the same draft is a new yes, which that Stop does not end.
    yield* world.discard;
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
  }),
);

scenario("one click: S8 Stop never says yes once a merge was sent", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    world.onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.sendAll;
    assert.deepEqual((yield* world.rested).state, { _tag: "interrupted", during: "merging" });
    assert.strictEqual(yield* reasonOf(world.stopSend), "batch-not-ready");
  }),
);

scenario(
  "one click: S6 a full disk after the check leaves nothing that looks as if it went on",
  (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.comparing.check = differsAt();
      // The save right after the one that makes it ready.
      let isSet = false;
      const held = world.comparing;
      held.meanwhile = Effect.suspend(() => {
        isSet = true;
        return Effect.asVoid(world.failSavesAfter(1));
      });
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.isTrue(isSet);
      assert.notProperty(batch, "agreed");
      assert.isFalse(world.onshape.calls.some(isMerge));
      yield* world.allowSaves;
    }),
);

for (const isCareful of [false, true])
  scenario(
    `one click: S8 a branch that others may have used outlives ${isCareful ? "a merge by hand" : "a merge by itself"}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(wider);
        world.look(lookOf("Extrude/1+0", { name: "Front plate" }));
        // Somebody is in another tab before our write, and the history shows only the last entry once.
        onshape.interfere({
          on: isUpdate,
          before: Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id)),
        });
        onshape.interfere({
          on: isHistoryRead,
          answer: () => ({ status: 200, body: onshape.branches()[0]!.history.slice(0, 1) }),
        });
        onshape.interfere({ on: isSetLook, lose: "request" });
        yield* world.sendAll;
        yield* waits(world, "interrupted");
        const [first] = onshape.branches();
        if (isCareful) {
          yield* world.apply;
          yield* world.settled;
          yield* world.merge;
          assert.strictEqual((yield* world.landed).state._tag, "merged");
        } else {
          yield* world.sendAll;
          assert.strictEqual((yield* world.rested).state._tag, "merged");
        }
        yield* world.refreshed;
        assert.deepEqual(
          onshape.branches().map(({ id }) => id),
          [first!.id],
        );
      }),
  );

scenario(
  "one click: S8 a branch of which an older version noted nothing outlives a merge",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      yield* world.apply;
      yield* waits(world, "ready-to-merge");
      const [first] = onshape.branches();
      // Main has moved, so the first click makes a new branch and sets this one aside.
      onshape.editElsewhere(onshape.mainId);
      yield* world.merge;
      yield* world.settled;
      assert.lengthOf(onshape.branches(), 2);
      yield* world.rewriteSaved((text) => {
        const saved = JSON.parse(text);
        assert.deepEqual(
          saved.retiredBranches.map((one: { isProven?: boolean }) => one.isProven),
          [true],
        );
        delete saved.retiredBranches[0].isProven;
        return JSON.stringify(saved);
      });
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      yield* world.refreshed;
      assert.deepEqual(
        onshape.branches().map(({ id }) => id),
        [first!.id],
      );
    }),
);

scenario("one click: S4 a new hole that nobody could compare is for the user to look at", (world) =>
  Effect.gen(function* () {
    const hole = feature("new-hole", "hole", "Bolt hole", [quantity("holeDiameterV3", "4 mm")]);
    world.change(addLast(hole));
    world.comparing.check = { _tag: "not-compared", reason: "out-of-time" };
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "hole");
    yield* world.discard;
    // Compared, it is known where it is.
    world.comparing.check = { _tag: "same" };
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
  }),
);

scenario("one click: S5 a part named here waits when somebody was in main since", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.look(lookOf("Extrude/1+0", { name: "Front plate" }));
    onshape.edit(onshape.mainId, "in another tab", (features) => features);
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "same-look");
  }),
);

scenario("one click: S5 changes by others wait also when Onshape's shape is not here", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    world.breakModels("fail");
    onshape.edit(
      onshape.mainId,
      "adds one",
      addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")),
    );
    yield* world.sendAll;
    yield* waits(world, "ready-to-merge", "others-changed");
  }),
);

scenario("one click: S7 a second click while it runs starts nothing", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    const goOn = yield* Deferred.make<void>();
    world.comparing.meanwhile = Deferred.await(goOn);
    yield* world.sendAll;
    assert.strictEqual(yield* reasonOf(world.sendAll), "batch-in-progress");
    // Nor does the careful one from another window take part in it.
    assert.strictEqual(yield* reasonOf(world.apply), "batch-in-progress");
    yield* Deferred.succeed(goOn, undefined);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
  }),
);

for (const lose of ["request", "answer"] as const)
  scenario(`one click: S9 a merge whose ${lose} is lost is never sent again by itself`, (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.onshape.interfere({ on: isMerge, lose });
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.deepEqual(batch.state, { _tag: "interrupted", during: "merging" });
      assert.notProperty(batch, "agreed");
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
  );

// Continue must not approve a check-only batch, undo Stop, replace another send, forget
// an uncertain result or merge twice. An interrupted send stays still until that click.
for (const next of [
  "clean",
  "different",
  "stopped",
  "replaced",
  "check only",
  "restarted",
] as const)
  scenario(`one click: Continue after lost contact, ${next}`, (world) =>
    Effect.gen(function* () {
      world.change(wider);
      world.onshape.interfere({ on: isCreateBranch, lose: "request" });
      yield* next === "check only" ? world.apply : world.sendAll;
      const old = yield* waits(world, "interrupted");
      assert.strictEqual(!!old.agreed, next !== "check only");
      if (next === "different") world.comparing.check = differsAt();
      if (next === "stopped") yield* world.stopSend;
      if (next === "restarted") {
        yield* world.restart;
        assert.notProperty(yield* waits(world, "interrupted"), "agreed");
      }
      if (next === "replaced") {
        yield* world.discard;
        world.onshape.interfere({ on: isCreateBranch, lose: "request" });
        yield* world.sendAll;
        yield* waits(world, "interrupted");
      }
      const resume = world.continueSend(old.batchId);
      if (next === "clean" || next === "different") {
        yield* resume;
        if (next === "different") yield* waits(world, "ready-to-merge", "shape-differs");
        else {
          assert.strictEqual((yield* world.rested).state._tag, "merged");
          assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
        }
      } else {
        assert.strictEqual(yield* reasonOf(resume), "batch-changed");
        assert.isFalse(world.onshape.calls.some(isMerge));
      }
    }),
  );

scenario(
  "one click: S10 a send that was cut off goes on with the yes of the new click alone",
  (world) =>
    Effect.gen(function* () {
      const cutOffAt = () => world.onshape.interfere({ on: isCreateBranch, lose: "request" });
      world.change(wider);
      cutOffAt();
      yield* world.sendAll;
      yield* waits(world, "interrupted");
      yield* world.apply;
      yield* waits(world, "ready-to-merge");
      yield* world.discard;
      cutOffAt();
      yield* world.apply;
      yield* waits(world, "interrupted");
      yield* world.sendAll;
      assert.strictEqual((yield* world.rested).state._tag, "merged");
    }),
);

// New parts that are held to one that is there. Failures, beside A to H of the lane's list: the hold moves or
// changes something else and is offered for merge; Onshape says yes and holds nothing; the hold lands twice, or on
// what took the target's place; main lacks it after the merge and the card says all is well.

const heldTo = (part: CadPlacedPart, to = "Wheel", partId = "Boss"): CadPlacedPart => ({
  ...part,
  hold: {
    to,
    what: {
      documentId: OnshapeDocumentId.make("d".repeat(24)),
      elementId: OnshapeElementId.make("e".repeat(24)),
      versionId: null,
      configuration: "default",
      partId,
    },
  },
});
const motor = placedAt("Motor", known("JHD", BOUGHT), 0.5);
const doubtsHolds = (state: CadBatchState) =>
  state._tag === "merged-unverified" && state.lacksHolds === true;
const groupsInMain = ({ onshape }: World) =>
  (onshape.main().groups[ROBOT] ?? []).map(({ members }) =>
    members.map((id) => onshape.main().robots[ROBOT]!.find((one) => one.id === id)?.partId),
  );

placing("a new part is held to one that is there, and nothing else changes", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(
      heldTo(motor),
      ...twoBraces.map((one) => heldTo(one, "Base", "Extrude/1+0")),
    );
    yield* world.apply;
    const ready = yield* world.settled;
    assert.deepEqual(placedIn(ready.state)?.held, { count: 3, moved: [] });
    assert.deepEqual(groupsInMain(world), []);
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    yield* world.refreshed;
    const brace = braceIn(world);
    assert.deepEqual(groupsInMain(world), [
      ["JHD", "Boss"],
      [brace, "Extrude/1+0"],
      [brace, "Extrude/1+0"],
    ]);
    assert.isFalse(
      world.onshape.calls.filter(isHold).some(({ path }) => path.includes("a".repeat(24))),
    );
    assert.deepEqual(world.placing.parts, []);
  }),
);

placing("without a hold nobody looks at the mates", (world) =>
  Effect.gen(function* () {
    yield* world.place(motor);
    assert.notProperty(placedIn((yield* applyAndSettle(world)).state), "held");
    assert.isFalse(world.onshape.calls.some((call) => isHold(call) || isMatesRead(call)));
  }),
);

placing("a hold that moves something else is never offered for merge", (world) =>
  Effect.gen(function* () {
    world.onshape.warpHolds(([base, wheel, ...others]) => [
      base!,
      { ...wheel!, transform: rowsAt(0.15) },
      ...others,
    ]);
    yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
    const { state } = yield* applyAndSettle(world);
    if (state._tag !== "failed" || state.failure._tag !== "holds-change-others")
      return assert.fail(describeState(state));
    const { moved, ...others } = state.failure;
    assert.deepEqual(others, {
      _tag: "holds-change-others",
      parts: ["Motor"],
      changed: [],
      isUnreadable: false,
    });
    assert.deepEqual(
      moved.map(({ name, millimeters }) => [name, Math.round(millimeters)]),
      [["Wheel <1>", 50]],
    );
    // Loose, it can go.
    yield* world.discard;
    world.placing.parts = [motor];
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.deepEqual(world.robotInMain(), [...untouched, "JHD at 500"]);
    assert.deepEqual(groupsInMain(world), []);
  }),
);

for (const [what, answer, isUnreadable] of [
  ["holds nothing", { feature: { featureId: "nobody" } }, false],
  ["names nothing", {}, null],
] as const) {
  placing(`Onshape answers 200 to a hold and ${what}`, (world) =>
    Effect.gen(function* () {
      world.onshape.interfere({ on: isHold, answer: { status: 200, body: answer } });
      runOutOfTime(world, (call) => isHistoryRead(call) && world.onshape.calls.some(isHold));
      yield* world.place(heldTo(motor));
      const { state } = yield* applyAndSettle(world);
      assert.notStrictEqual(state._tag, "ready-to-merge");
      if (isUnreadable === false) assert.strictEqual(stopReason(state), "not-confirmed");
      assert.deepEqual(groupsInMain(world), []);
    }),
  );
}

placing("a robot whose mates cannot all be read holds nothing", (world) =>
  Effect.gen(function* () {
    const answer = ({ path }: OnshapeCall) => ({
      status: 200,
      body: { sourceMicroversion: path.split("/")[5]!, isComplete: false, features: [] },
    });
    world.onshape.interfere({ on: isMatesRead, answer });
    yield* world.place(heldTo(motor));
    const { state } = yield* applyAndSettle(world);
    if (state._tag !== "failed" || state.failure._tag !== "holds-change-others")
      return assert.fail(describeState(state));
    assert.isTrue(state.failure.isUnreadable);
    assert.isFalse(world.onshape.calls.some(isHold));
  }),
);

placing(
  "what a new size moves by itself is on the card",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "9 mm"));
      yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
      const { state } = yield* applyAndSettle(world);
      const moved = placedIn(state)?.held?.moved.map(({ name, millimeters }) => [
        name,
        Math.round(millimeters),
      ]);
      assert.deepEqual(moved, [["Wheel <1>", 20]]);
    }),
  [
    copyOf("Base", "Extrude/1+0", 0),
    {
      ...copyOf("Wheel", "Boss", 0.1),
      transform: (features) => rowsAt(JSON.stringify(features).includes("9 mm") ? 0.12 : 0.1),
    },
  ],
);

for (const [what, change] of [
  ["took out", (copies) => copies.filter(({ id }) => id !== "Wheel")],
  [
    "replaced",
    (copies) => copies.map((one) => (one.id === "Wheel" ? { ...one, partId: "Extrude/1+0" } : one)),
  ],
] satisfies ReadonlyArray<
  readonly [string, (copies: ReadonlyArray<FakeCopy>) => ReadonlyArray<FakeCopy>]
>) {
  placing(`a part that somebody ${what} holds nothing`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(heldTo(motor));
      onshape.editRobot(onshape.mainId, ROBOT, change);
      const { state } = yield* applyAndSettle(world);
      assert.strictEqual(stopReason(state), "hold-target-gone");
      assert.isFalse(onshape.calls.some(isInsert));
    }),
  );
}

for (const [how, interference] of [
  ["never arrives", { lose: "request" }],
  ["is lost after it took effect", { lose: "answer" }],
  ["arrives twice", { twice: true }],
] as const) {
  placing(`the hold ${how}, and main has it once`, (world) =>
    Effect.gen(function* () {
      yield* world.place(heldTo(motor));
      world.onshape.interfere({ on: isHold, ...interference });
      const { state } = yield* applyAndSettle(world);
      assert.notStrictEqual(state._tag, "ready-to-merge");
      if (state._tag !== "interrupted") yield* world.discard;
      assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
      assert.deepEqual(groupsInMain(world), [["JHD", "Boss"]]);
      assert.deepEqual(world.robotInMain(), [...untouched, "JHD at 500"]);
    }),
  );
}

for (const [when, before] of [
  ["right before the hold", true],
  ["right after it", false],
] as const) {
  placing(`somebody works on the branch ${when}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(heldTo(motor));
      const act = Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id));
      onshape.interfere({ on: isHold, ...(before ? { before: act } : { after: act }) });
      assert.strictEqual(stopReason((yield* applyAndSettle(world)).state), "branch-changed");
    }),
  );
}

placing("a merge that leaves the hold behind is not called done", (world) =>
  Effect.gen(function* () {
    yield* world.place(heldTo(motor));
    yield* applyAndSettle(world);
    world.onshape.forgetHoldsInMerges();
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.settled).state));
    // Nor at the next look.
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.read)!.state));
    // The part itself is there, so it is not sent again.
    assert.deepEqual(world.placing.parts, []);
    assert.deepEqual(world.robotInMain(), [...untouched, "JHD at 500"]);
  }),
);

placing("a merge whose holds could not be read is done once they can", (world) =>
  Effect.gen(function* () {
    yield* world.place(heldTo(motor));
    yield* applyAndSettle(world);
    const answer = { status: 500, body: {} };
    const after = Effect.sync(() => world.onshape.interfere({ on: isMatesRead, answer }));
    world.onshape.interfere({ on: isMerge, after });
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.settled).state));
    yield* world.merge;
    assert.strictEqual((yield* world.landed).state._tag, "merged");
    assert.deepEqual(groupsInMain(world), [["JHD", "Boss"]]);
  }),
);

placing(
  "a new part that came in fixed is never held, which would fix what it is held to",
  (world) =>
    Effect.gen(function* () {
      world.onshape.warpInserts((copies) => [
        ...copies.slice(0, -1),
        { ...copies.at(-1)!, fixed: true },
      ]);
      yield* world.place(heldTo(motor));
      const { state } = yield* applyAndSettle(world);
      assert.isTrue(state._tag === "failed" && state.failure._tag === "holds-change-others");
      assert.isFalse(world.onshape.calls.some(isHold));
    }),
);

placing("a Weaver that holds nothing sends and merges no hold of another one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor));
    world.placing.canHold = false;
    yield* world.restart;
    assert.strictEqual(yield* reasonOf(world.apply), "batch-of-other-app");
    assert.isFalse(onshape.calls.some(isCreateBranch));
    world.placing.canHold = true;
    yield* world.restart;
    yield* applyAndSettle(world);
    world.placing.canHold = false;
    yield* world.restart;
    assert.strictEqual(yield* reasonOf(world.merge), "batch-of-other-app");
    assert.isFalse(onshape.calls.some(isMerge));
    yield* world.discard;
  }),
);

placing("answers about another version of main prove nothing", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor));
    yield* applyAndSettle(world);
    const branch = onshape.branches()[0]!.microversion;
    onshape.forgetHoldsInMerges();
    yield* world.merge;
    // As if Onshape gave main's version the answers of the branch.
    const isOfMain = (call: OnshapeCall) =>
      isAssemblyRead(call) && call.path.includes(`/m/${onshape.main().microversion}/`);
    const branchSays = (call: OnshapeCall) =>
      onshape.perform({ ...call, path: call.path.replace(/\/m\/\w+/, `/m/${branch}`) });
    yield* world.settled;
    onshape.interfere({ on: isOfMain, answer: branchSays });
    onshape.interfere({ on: isOfMain, answer: branchSays });
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.read)!.state));
  }),
);

placing("a color is no reason for another part to change its name", (world) =>
  Effect.gen(function* () {
    world.look(lookOf("Boss", { color: graphite }));
    world.onshape.warpInserts(([base, ...others]) => [
      { ...base!, name: "Mystery part" },
      ...others,
    ]);
    yield* world.place(heldTo(motor));
    const { state } = yield* applyAndSettle(world);
    assert.isTrue(state._tag === "failed" && state.failure._tag === "holds-change-others");
  }),
);

placing("a name, a size and a hold go together", (world) =>
  Effect.gen(function* () {
    world.look(named);
    world.change(setValue("Boss", "depth", "9 mm"));
    yield* world.place(heldTo(motor));
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.strictEqual(looksInMain(world).Boss?.name, "Front wheel");
    assert.deepEqual(groupsInMain(world), [["JHD", "Boss"]]);
  }),
);

placing(
  "what somebody moved while it merged stays in doubt, also when they move it back",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
      yield* applyAndSettle(world);
      const wheelAt = (x: number) =>
        Effect.sync(() => onshape.editRobot(onshape.mainId, ROBOT, movedTo(isWheel, x)));
      onshape.interfere({ on: isMerge, before: wheelAt(0.3), after: wheelAt(0.1) });
      yield* world.merge;
      assert.isTrue(doubtsHolds((yield* world.settled).state));
      yield* world.merge;
      assert.isTrue(doubtsHolds((yield* world.read)!.state));
    }),
);

placing("more holds than one look at the history covers", (world) =>
  Effect.gen(function* () {
    const many = Array.from({ length: 45 }, (_, at) =>
      heldTo(placedAt(`Motor ${at}`, known("JHD", BOUGHT), 1 + at / 10)),
    );
    yield* world.place(...many);
    assert.strictEqual((yield* applyAndMerge(world)).state._tag, "merged");
    assert.lengthOf(groupsInMain(world), many.length);
    assert.lengthOf(world.onshape.calls.filter(isHold), many.length);
  }),
);

const movedTo =
  (id: (copy: FakeCopy) => boolean, x: number) =>
  (copies: ReadonlyArray<FakeCopy>): ReadonlyArray<FakeCopy> =>
    copies.map((one) => (id(one) ? { ...one, transform: rowsAt(x) } : one));
const isWheel = ({ id }: FakeCopy) => id === "Wheel";

placing("a robot that Onshape says something else of since its check is not merged", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
    yield* applyAndSettle(world);
    onshape.solveVersions(movedTo(isWheel, 0.3));
    yield* world.merge;
    const { state } = yield* world.settled;
    assert.isTrue(state._tag === "failed" && state.failure._tag === "holds-change-others");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

placing("nor is a merge called done when Onshape says it only after that", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
    yield* applyAndSettle(world);
    const after = Effect.sync(() => onshape.solveVersions(movedTo(isWheel, 0.3)));
    onshape.interfere({ on: isMerge, after });
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.settled).state));
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.read)!.state));
  }),
);

placing("a new part that is elsewhere in the full answer is not held there", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.solveVersions(movedTo(({ partId }) => partId === "JHD", 0.9));
    yield* world.place(heldTo(motor));
    const { state } = yield* applyAndSettle(world);
    assert.strictEqual(stopReason(state), "unexpected-result");
    assert.isFalse(onshape.calls.some(isHold));
  }),
);

placing("a target that is another part in the full answer holds nothing", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.solveVersions((copies) =>
      copies.map((one) => (isWheel(one) ? { ...one, partId: "Extrude/1+0" } : one)),
    );
    yield* world.place(heldTo(motor));
    const { state } = yield* applyAndSettle(world);
    assert.strictEqual(stopReason(state), "hold-target-gone");
    assert.isFalse(onshape.calls.some(isHold));
  }),
);

placing("Onshape says something else while a second merge waits for a lost one", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
    yield* applyAndSettle(world);
    onshape.interfere({ on: isMerge, lose: "request" });
    yield* Effect.gen(function* () {
      yield* world.merge;
      assert.strictEqual((yield* world.settled).state._tag, "interrupted");
      yield* world.merge;
      assert.strictEqual((yield* world.mergeAtOnce).state._tag, "merging");
      onshape.solveVersions(movedTo(isWheel, 0.3));
      const calls = onshape.calls.length;
      for (let seconds = 0; onshape.calls.length === calls && seconds < 40; seconds += 1) {
        yield* TestClock.adjust("1 second");
        // As slow as a save of Weaver's, so that it has its turn in every second.
        yield* Effect.promise(() =>
          NodeFS.promises.writeFile(`${world.file}.turn`, "", { flush: true }),
        );
      }
    }).pipe(Effect.provide(TestClock.layer()));
    const { state } = yield* world.settled;
    assert.isTrue(state._tag === "failed" && state.failure._tag === "holds-change-others");
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
  }),
);

placing("an insert that names a part that was there sends nothing, and loses nothing", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const body = {
      insertInstanceResponses: [{ occurrences: [{ path: ["Wheel"], transform: null }] }],
    };
    onshape.interfere({ on: isInsert, answer: { status: 200, body } });
    yield* world.place(motor);
    const { state } = yield* applyAndSettle(world);
    assert.strictEqual(stopReason(state), "unexpected-result");
    onshape.editElsewhere(onshape.mainId);
    assert.strictEqual((yield* world.discard).state._tag, "discarded");
    assert.lengthOf(world.placing.parts, 1);
  }),
);

placing("a held part that is in main leaves the list, also when a name is missing there", (world) =>
  Effect.gen(function* () {
    world.look(named);
    yield* world.place(heldTo(motor));
    yield* applyAndSettle(world);
    world.onshape.forgetLooksInMerges();
    yield* world.merge;
    yield* world.settled;
    yield* world.merge;
    const { state } = (yield* world.read)!;
    assert.isTrue(state._tag === "merged-unverified" && state.lacksLooks);
    assert.deepEqual(world.placing.parts, []);
  }),
);

placing("a merge whose answer was lost is found, and its holds are proven", (world) =>
  Effect.gen(function* () {
    yield* world.place(heldTo(motor));
    yield* applyAndSettle(world);
    world.onshape.interfere({ on: isMerge, lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    yield* finish(world);
    assert.deepEqual(groupsInMain(world), [["JHD", "Boss"]]);
    assert.strictEqual(world.onshape.calls.filter(isMerge).length, 1);
  }),
);

placing("without an answer, what somebody moved while it merged stays in doubt too", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
    yield* applyAndSettle(world);
    const wheelAt = (x: number) =>
      Effect.sync(() => onshape.editRobot(onshape.mainId, ROBOT, movedTo(isWheel, x)));
    onshape.interfere({ on: isMerge, before: wheelAt(0.3), after: wheelAt(0.1), lose: "answer" });
    yield* world.merge;
    yield* world.settled;
    yield* world.merge;
    assert.isTrue(doubtsHolds((yield* world.read)!.state));
  }),
);

// Not `placing`, whose last check takes two parts in a row for the same one.
scenario(
  "placing: three holds go through with what real Onshape answered to them",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      // Its document, assembly and Part Studio are those of this world, and all else is as recorded.
      const { rootAssembly } = recordedHolds.start.definition;
      const studio = rootAssembly.instances.find(({ type }) => type === "Part")!.elementId;
      const { made, start, before, after } = JSON.parse(
        JSON.stringify(recordedHolds)
          .replaceAll(rootAssembly.documentId, "d".repeat(24))
          .replaceAll(rootAssembly.elementId, ROBOT)
          .replaceAll(studio, "e".repeat(24))
          .replaceAll('"JHD"', '"Boss"'),
      ) as typeof recordedHolds;
      const was = start.definition.rootAssembly;
      onshape.editRobot(onshape.mainId, ROBOT, () =>
        was.occurrences.flatMap(({ path: [id, ...inside], transform }) => {
          const { name, partId } = was.instances.find((one) => one.id === id)!;
          return inside.length > 0 || !partId ? [] : [{ id: id!, name, partId, transform }];
        }),
      );
      const parts = onshape.main().robots[ROBOT]!.length;
      onshape.replay(ROBOT, { copies: made.ids, groups: made.groups.map(({ id }) => id) }, (now) =>
        now.groups === 3 ? after : now.copies > parts ? before : start,
      );
      const at = (nth: number): CadPlacedPart => ({
        ...heldTo(placedAt(`Plate ${nth}`, known("Boss"), 0), made.groups[nth]!.members[1]),
        place: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1 + nth / 5, 1, 0.5, 1],
      });
      yield* world.place(at(0), at(1), at(2));
      yield* world.apply;
      const { state } = yield* world.settled;
      assert.deepEqual(placedIn(state)?.held, { count: 3, moved: [] });
      yield* world.merge;
      assert.strictEqual((yield* world.landed).state._tag, "merged");
      // As they were sent, whatever the recording says.
      assert.deepEqual(
        onshape.main().groups[ROBOT]!.map(({ id, members }) => ({ id, members })),
        made.groups,
      );
      assert.deepEqual(world.placing.parts, []);
    }),
  undefined,
  (onshape) => onshape.addAssembly({ name: "Robot", copies: [] }),
);

const HOLDING_SAVES = 21;
for (let nth = 1; nth <= HOLDING_SAVES; nth += 1) {
  placing(`Weaver dies right after save ${nth} of ${HOLDING_SAVES} with a hold`, (world) =>
    Effect.gen(function* () {
      yield* world.place(heldTo(motor));
      const died = yield* world.dieAfterSave(nth);
      const drive = Effect.gen(function* () {
        yield* world.apply;
        yield* world.settled;
        yield* world.merge;
        return yield* Effect.never;
      });
      yield* Effect.raceFirst(died, drive);
      yield* world.restart;
      yield* finish(world);
      assert.deepEqual(groupsInMain(world), [["JHD", "Boss"]]);
      assert.deepEqual(world.robotInMain(), [...untouched, "JHD at 500"]);
    }),
  );
}
placing("the saves that a hold was cut off at are all there are", (world) =>
  Effect.gen(function* () {
    yield* world.place(heldTo(motor));
    yield* applyAndMerge(world);
    assert.strictEqual(world.saves(), HOLDING_SAVES);
  }),
);

placing("one click: a new part that is held goes into main, held", (world) =>
  Effect.gen(function* () {
    world.change(addBrace);
    yield* world.place(heldTo(motor), heldTo(twoBraces[0]!, "Base", "Extrude/1+0"));
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", describeState(state));
    assert.deepEqual(groupsInMain(world), [
      ["JHD", "Boss"],
      [braceIn(world), "Extrude/1+0"],
    ]);
  }),
);

placing(
  "one click: S2 what a new size moves beside a held part waits for the user",
  (world) =>
    Effect.gen(function* () {
      world.change(setValue("Boss", "depth", "9 mm"));
      yield* world.place(heldTo(motor, "Base", "Extrude/1+0"));
      yield* world.sendAll;
      yield* waits(world, "ready-to-merge", "robot");
      assert.deepEqual(groupsInMain(world), []);
    }),
  [
    copyOf("Base", "Extrude/1+0", 0),
    {
      ...copyOf("Wheel", "Boss", 0.1),
      transform: (features) => rowsAt(JSON.stringify(features).includes("9 mm") ? 0.12 : 0.1),
    },
  ],
);

placing("one click: S2 a hold beside which others wrote is for the user", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.place(heldTo(motor));
    onshape.interfere({
      on: isHold,
      before: Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id)),
    });
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "failed");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

// A merge into a main that had just moved. O1 to O11 are in the lane's list: Onshape overwrites what somebody
// saved right before, and says nothing.

/** Somebody saves to main after Weaver's last look at it. */
const saveBeforeMerge = ({ onshape }: World, change: Change) =>
  onshape.interfere({
    on: isMerge,
    before: Effect.sync(() => onshape.edit(onshape.mainId, "just in time", change)),
  });
/** Absent is what it says when it names nothing. An empty list would read like "nothing is lost". */
const overwrittenOf = (state: CadBatchState) =>
  "overwritten" in state ? state.overwritten : undefined;
const isPast = ({ method, path }: OnshapeCall) =>
  method === "GET" && /\/m\/[0-9a-f]{24}\/(?:elements|e\/e{24}\/features)$/.test(path);
for (const [title, mine, theirs, names] of [
  ["O2 the same size", wider, setValue("Fillet", "radius", "6 mm"), ["Fillet 1"]],
  ["O2 a feature that this deletes", remove("Fillet"), wider, ["Fillet 1"]],
  ["O1 another feature", wider, setValue("Boss", "depth", "9 mm"), undefined],
  ["O1 a new feature", wider, addLast(fillet("theirs", "Theirs", "Extrude", "1 mm")), undefined],
  ["O1 a feature that they delete", wider, remove("Boss"), undefined],
] as const)
  scenario(`${title}, saved right before the merge, is named only when it is gone`, (world) =>
    Effect.gen(function* () {
      world.change(mine);
      saveBeforeMerge(world, theirs);
      const { state } = yield* applyAndMerge(world);
      assert.isTrue("unchecked" in state && state.unchecked, describeState(state));
      assert.deepEqual(overwrittenOf(state), names && [...names]);
    }),
  );

scenario(
  "O1 O2 what somebody does after the merge changes nothing about what it overwrote",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.change(wider);
      const theirs = setValue("Fillet", "radius", "6 mm");
      saveBeforeMerge(world, theirs);
      // They notice at once, and put it back before Weaver has read main.
      onshape.interfere({
        on: (call) => isListRead(call) && onshape.calls.some(isMerge),
        before: Effect.sync(() => onshape.edit(onshape.mainId, "again", theirs)),
      });
      yield* world.apply;
      yield* world.settled;
      yield* world.merge;
      // No sync follows, because main does not hold the draft any more.
      const { state } = yield* world.landed;
      assert.deepEqual(overwrittenOf(state), ["Fillet 1"], describeState(state));
    }),
);

for (const isSaved of [false, true])
  placing(
    `O1 a merge that arrives twice ${isSaved ? "after a save" : "alone"} blames nobody for our own`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(addBrace);
        yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
        onshape.interfere({
          on: isMerge,
          twice: true,
          ...(isSaved && {
            before: Effect.sync(() =>
              onshape.edit(onshape.mainId, "just in time", setValue("Boss", "depth", "9 mm")),
            ),
          }),
        });
        const { state } = yield* applyAndMerge(world);
        assert.isTrue("unchecked" in state && state.unchecked, describeState(state));
        assert.notProperty(state, "overwritten");
      }),
  );

scenario("O5 a merge into the main that was checked reads nothing about the past", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    const { state } = yield* applyAndMerge(world);
    assert.strictEqual(state._tag, "merged");
    assert.notProperty(state, "overwritten");
    assert.isFalse(world.onshape.calls.some(isPast));
  }),
);

scenario("O4 what cannot be read is not named, and the merge stands", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(wider);
    saveBeforeMerge(world, setValue("Fillet", "radius", "6 mm"));
    onshape.interfere({ on: isPast, answer: { status: 404, body: { message: "Not found." } } });
    const { state, checkedAgainst } = yield* applyAndMerge(world);
    assert.isTrue(state._tag === "merged" && state.unchecked);
    assert.isTrue("mergedInto" in state && state.mergedInto !== checkedAgainst);
    assert.notProperty(state, "overwritten");
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
  }),
);

scenario("O6 without the answer to the merge nobody knows what it overwrote", (world) =>
  Effect.gen(function* () {
    world.change(wider);
    yield* world.apply;
    yield* world.settled;
    world.onshape.interfere({
      on: isMerge,
      before: Effect.sync(() =>
        world.onshape.edit(world.onshape.mainId, "just in time", setValue("Boss", "depth", "9 mm")),
      ),
      lose: "answer",
    });
    yield* world.merge;
    yield* world.settled;
    // The button is "Check what happened" by now.
    yield* world.merge;
    const { state } = yield* world.settled;
    assert.isTrue("mergedInto" in state && state.mergedInto === null, describeState(state));
    assert.notProperty(state, "overwritten");
  }),
);

placing("O7 an assembly that this send and somebody else changed is named", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.change(addBrace);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    onshape.interfere({
      on: isMerge,
      before: Effect.sync(() =>
        onshape.editRobot(onshape.mainId, ROBOT, (copies) =>
          copies.map((copy, at) => (at === 0 ? { ...copy, transform: rowsAt(0.9) } : copy)),
        ),
      ),
    });
    const { state } = yield* applyAndMerge(world);
    const [robot] = overwrittenOf(state) ?? [];
    assert.isString(robot, describeState(state));
    assert.lengthOf(overwrittenOf(state)!, 1);
  }),
);

for (const isAgain of [false, true])
  scenario(
    `O11 main is the last thing read before a merge${isAgain ? " that is sent again" : ""}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.change(wider);
        yield* world.apply;
        yield* world.settled;
        if (isAgain) {
          onshape.interfere({ on: isMerge, lose: "request" });
          yield* world.merge;
          yield* world.settled;
          yield* world.merge;
          // After the third look its time is up, and the next one may be sent.
          let looks = 0;
          onshape.interfere({
            on: (call) => isVersionRead(call) && ++looks === 3,
            after: Effect.sync(() => world.passTime(31_000)),
          });
        }
        yield* world.mergeAtOnce;
        yield* world.landed;
        const { calls } = onshape;
        const last = calls[calls.findLastIndex(isMerge) - 1]!;
        assert.isTrue(isVersionRead(last) && last.path.includes(onshape.mainId), last.path);
      }),
  );

// Onshape answers a write before it shows it, and changes features by itself. G1 to G9 are in the lane's list for
// sends that stopped with nobody else there.

/** Comes from another tab of the same document. Onshape writes the version of that tab beside it. */
const derived = feature("Derived", "importDerived", "Derived 1", [
  {
    btType: "BTMParameterReferencePartStudio-3302",
    parameterId: "partStudio",
    namespace: `e${"9".repeat(24)}::m${"1".repeat(24)}`,
  },
]);
/** As large as the one it happened with, and made up. */
const bigPart = [derived, ...plate, ...row(191, "Old")];
const bigScenario = (
  title: string,
  run: (world: World) => Effect.Effect<void, unknown, Scope.Scope>,
) =>
  scenario(title, run, bigPart, (onshape) => {
    withSizes(onshape);
    for (let at = 0; at < 9; at += 1) onshape.forceState(`Old ${at}`, "INFO");
  });
// While cleanup owns the file, it can disappear between exists and read.
// A size click must proceed without consulting that retiring preview.
bigScenario("Preview: Send skips a shared size preview during cleanup", (world) =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.change(setValue("Boss", "depth", "6 mm"));
    yield* world.built();
    assert.strictEqual((yield* previewed(world))._tag, "ready");
    world.onshape.interfere({
      on: isDeleteBranch,
      before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    world.change(() => world.draft().baseFeatures);
    world.changeVariable();
    yield* world.built();
    const listener = yield* Effect.forkScoped(world.preview());
    yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
    let reads = 0;
    world.trackPreviewLookups(() => reads++);
    const sent = yield* world.sendAll.pipe(
      Effect.timeout("2 seconds"),
      Effect.ensuring(Deferred.succeed(release, undefined)),
    );
    assert.strictEqual(reads, 0);
    assert.strictEqual(sent.state._tag, "applying");
    yield* Fiber.join(listener);
    yield* world.refreshed;
    assert.deepEqual(sizesIn(world), newSizes);
    assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
  }),
);

// The mesh may precede a refusal. Only a missing part or an unmatched
// assembly needs that picture. Tools must never mistake it for a result.
for (const assembly of [false, true]) {
  bigScenario(`Preview: P6 quiet picture before features (assembly: ${assembly})`, (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      world.onshape.interfere({
        on: isTableWrite,
        after: Effect.sync(() => world.onshape.forceState("Boss", "ERROR")),
      });
      yield* world.built(assembly);
      const revision = world.draft().revision;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* world.checkDraft();
      const shown = yield* Deferred.make<void>();
      const panel = yield* world.watch().pipe(
        Stream.tap(({ preview, verdict }) =>
          Effect.gen(function* () {
            assert.notStrictEqual(preview?._tag, "building");
            if (preview?._tag !== "ready") return;
            assert.isFalse(assembly, "the complete local part must remain on screen");
            assert.isTrue(preview.checking);
            assert.strictEqual(preview.draftRevision, revision);
            assert.isUndefined(verdict);
            yield* Deferred.succeed(shown, undefined);
          }),
        ),
        Stream.filter((state) => !!state.verdict),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(held);
      if (assembly) {
        // Placement can discover the gap after the mesh has arrived.
        const picture = Option.getOrThrow(
          yield* world.placementPreview().pipe(
            Stream.filter((p) => !!p),
            Stream.runHead,
          ),
        );
        assert.include(picture, { _tag: "ready", checking: true, draftRevision: revision });
      } else yield* Deferred.await(shown);
      assert.isNull(yield* world.previewStatus());
      assert.isNull(yield* world.verdict());
      assert.isNull(yield* world.read);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(panel)).verdict?._tag, "disagrees");
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      assert.isFalse(world.onshape.calls.some(isMerge));
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("6 seconds")),
  );
}

// Undo before a write must leave only foreign workspaces after restart.
// After a write, record its proof but skip obsolete reads that could delay Send.
// A version still behind that proof must not strand our workspace as foreign.
for (const pause of [
  "workspace list",
  "workspace list before rebuild notification",
  "foreign edit",
  "write history",
  "write before rebuild notification",
  "write with late version",
  "write after rebuild",
] as const) {
  bigScenario(`Preview: early Undo during ${pause} retires only our workspace`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const written = pause.startsWith("write");
      const foreign = pause === "foreign edit";
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const undone = yield* Deferred.make<void>();
      const decision = yield* Deferred.make<void>();
      if (written) {
        world.changeVariable("width", "60 mm");
        yield* world.built();
        assert.strictEqual((yield* previewed(world))._tag, "ready");
        if (pause === "write with late version") onshape.answerLate(isVersionRead, 2);
      }
      onshape.interfere({
        on: written
          ? isHistoryRead
          : (call) => call.method === "GET" && call.path.endsWith("/workspaces"),
        after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      world.changeVariable("height", "30 mm");
      if (pause === "write after rebuild") yield* world.built();
      else yield* world.rebuilding("incomplete");
      const changed = world.draft().revision;
      const watching = yield* world.watch().pipe(
        Stream.runForEach(({ result }) =>
          result && result.draftRevision > changed
            ? Deferred.succeed(undone, undefined)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      const branch = onshape.branches()[0]!;
      assert.lengthOf(onshape.calls.filter(isTableWrite), written ? 2 : 0);
      const beforeUndo = onshape.calls.length;
      if (foreign) onshape.editElsewhere(branch.id);
      const obsoleteRead = (call: OnshapeCall) =>
        (isListRead(call) && call.path.includes(branch.id)) ||
        (isFaces(call) && call.path.includes(branch.microversion));
      onshape.interfere({
        on: (call) =>
          obsoleteRead(call) ||
          (call.path.includes(branch.id) && (foreign ? isVersionRead(call) : isDeleteBranch(call))),
        after: Deferred.succeed(decision, undefined).pipe(Effect.asVoid),
      });
      world.undoVariable();
      if (written) world.changeVariable("width", "60 mm");
      // The workspace list or history can return before the notification for a saved Undo.
      const delayed = pause.endsWith("before rebuild notification");
      if (!delayed) {
        yield* world.built(true);
        yield* Deferred.await(undone).pipe(Effect.timeout("2 seconds"));
        if (written) yield* world.sendAll;
      }
      yield* Deferred.succeed(release, undefined);
      // The Send goes first, and it also has to wait for a version that comes late.
      yield* Deferred.await(decision).pipe(Effect.timeout("8 seconds"));
      yield* Fiber.interrupt(watching);
      assert.deepEqual(onshape.calls.slice(beforeUndo).filter(obsoleteRead), []);
      if (written) {
        if (delayed) yield* world.sendAll;
        yield* world.refreshed;
        assert.deepEqual(sizesIn(world)?.slice(0, 2), ["width 60 mm", "height 20 mm"]);
        assert.lengthOf(onshape.calls.filter(isMerge), 1);
      } else {
        assert.isFalse(onshape.calls.some(isTableWrite));
        assert.isFalse(onshape.calls.some(isMerge));
      }
      yield* world.restart;
      assert.deepEqual(
        onshape.branches().map(({ id }) => id),
        foreign ? [branch.id] : [],
      );
    }),
  );
}

// The picture may be visible while the feature list is still coming. An extra
// size undone within the typing delay keeps its check. Once replaced, even
// a late reply must not restore the old check or change what Send writes.
// A real change must stop before verifying the old table and merge both sizes.
for (const when of [
  "immediately",
  "later",
  "after a quiet check and Undo",
  "after a quiet check and Undo with the extra size drawn locally",
  "after a quiet check and Undo with all sizes drawn locally",
  "after a quiet check, Undo and the reply",
  "after a slow Undo",
  "after the reply",
  "without Undo",
] as const) {
  bigScenario(`Preview: Send ${when} after editing a visible but unchecked size`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const release = yield* Deferred.make<void>();

      onshape.interfere({
        on: isListRead,
        after: Effect.uninterruptible(Deferred.await(release)),
      });
      world.changeVariable();
      // Neither the extra size nor the restored size should retire a written
      // workspace just because the local rebuild completed.
      const complete = when.endsWith("all sizes drawn locally");
      const extra = when.endsWith("drawn locally");
      yield* world.built(complete);
      const scheduled = when.startsWith("after a quiet check");
      if (scheduled) yield* world.checkDraft();
      const shown = yield* Deferred.make<string>();
      const edits = yield* Queue.unbounded<number>();
      let seen = scheduled ? world.draft().revision : -1;
      const watching = yield* world.watch().pipe(
        Stream.runForEach(({ result, preview }) => {
          if (preview?._tag === "ready" && preview.checking)
            return Deferred.succeed(shown, preview.batchId);
          if (
            !result ||
            result.draftRevision <= seen ||
            (result.stop && preview?._tag !== "building")
          )
            return Effect.void;
          seen = result.draftRevision;
          return Queue.offer(edits, seen);
        }),
        Effect.forkScoped,
      );
      if (!scheduled) assert.strictEqual(yield* Queue.take(edits), world.draft().revision);
      yield* TestClock.adjust(scheduled ? "10 seconds" : "1 second");
      if (complete) {
        // Only a placement can see the provisional picture of a complete part.
        const picture = Option.getOrThrow(
          yield* world.placementPreview().pipe(
            Stream.filter((p) => !!p),
            Stream.runHead,
          ),
        );
        if (picture?._tag !== "ready" || !picture.checking) return assert.fail("no early picture");
        yield* Deferred.succeed(shown, picture.batchId);
      }
      const first = yield* Deferred.await(shown);
      const branch = onshape.branches()[0]!;
      const before = onshape.calls.length;
      world.changeVariable("height", "30 mm");
      yield* world.built(extra);
      assert.strictEqual(yield* Queue.take(edits), world.draft().revision);
      const quick = scheduled || when === "immediately" || when === "later";
      // The robot can take 2.4 seconds to undo the extra edit while the list is pending.
      yield* TestClock.adjust(quick ? "2400 millis" : "5900 millis");
      const undo = when !== "without Undo";
      if (undo) {
        world.undoVariable();
        world.changeVariable();
        yield* world.built(complete);
        assert.strictEqual(yield* Queue.take(edits), world.draft().revision);
      }
      if (when === "after a quiet check and Undo" || (extra && !complete))
        yield* TestClock.adjust("270 millis");
      else if (when !== "immediately") yield* TestClock.adjust("4 seconds");
      if (when.endsWith("the reply") || !undo) {
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust("100 millis");
      }
      const sent = yield* world.sendAll.pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* world.refreshed;
      yield* Fiber.interrupt(watching);
      if (!quick) {
        const stale = onshape.calls.slice(before).filter((call) => call.path.includes(branch.id));
        assert.isFalse(stale.some(isTableRead));
        assert.isTrue(stale.some(isDeleteBranch));
      }
      assert.strictEqual(sent.batchId === first, quick);
      assert.deepEqual(sizesIn(world)?.slice(0, 2), [
        "width 50 mm",
        undo ? "height 20 mm" : "height 30 mm",
      ]);
      if (quick || !undo) {
        assert.lengthOf(onshape.calls.filter(isCreateBranch), quick ? 1 : 2);
        assert.lengthOf(onshape.calls.filter(isTableWrite), quick ? 1 : 2);
        // A complete local size also checks the merged Main microversion.
        const lists = onshape.calls.filter(onBranch(world, isListRead));
        assert.lengthOf(
          lists.filter((call) => !call.path.includes(onshape.main().microversion)),
          quick ? 1 : 2,
        );
      } else {
        // The middle revision may already have written before Undo.
        assert.isAtLeast(onshape.calls.filter(isCreateBranch).length, 2);
        assert.isAtMost(onshape.calls.filter(isTableWrite).length, 3);
      }
      assert.lengthOf(onshape.calls.filter(isMerge), 1);
    }).pipe(Effect.provide(TestClock.layer()), Effect.timeout("8 seconds")),
  );
}

bigScenario("Preview: P7 a new size can finish while the first feature read is stalled", (world) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    world.onshape.interfere({
      on: isListRead,
      before: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    });
    world.changeVariable();
    yield* world.built();
    const first = world.draft().revision;
    const watching = yield* world.watch().pipe(
      Stream.filter(
        ({ preview }) =>
          preview?._tag === "ready" && !preview.checking && preview.draftRevision > first,
      ),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"));
    world.changeVariable("height", "30 mm");
    yield* world.built();
    const state = Option.getOrThrow(
      yield* Fiber.join(watching).pipe(
        Effect.timeout("5 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      ),
    );
    assert.isTrue(yield* Deferred.isDone(stopped));
    assert.strictEqual(state.preview?.draftRevision, world.draft().revision);
    assert.isFalse(world.onshape.calls.some(isMerge));
    assert.lengthOf(world.onshape.branches(), 1);
  }),
);

// Undo or a newer edit must free the document for the next drawing, but a
// click that already claimed the draft still owns that exact check.
for (const slow of ["list", "shape"] as const) {
  bigScenario(`Preview: early rebuild drops the obsolete ${slow} after Undo`, (world) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: slow === "list" ? isListRead : isFaces,
        before: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
      });
      world.changeVariable();
      yield* world.rebuilding("incomplete");
      const watching = yield* world.watch().pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"));
      world.undoVariable();
      yield* world.built(true);
      yield* Deferred.await(cancelled).pipe(
        Effect.timeout("2 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      yield* Fiber.interrupt(watching);
      assert.isFalse(world.onshape.calls.some(isMerge));
      assert.deepEqual(world.onshape.main().tables[SIZES], sizes);
      assert.isNull(yield* world.read);
    }),
  );
}

bigScenario(
  "Preview: early rebuild coalesces typing and a click keeps the last size through Undo",
  (world) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      const revisions = yield* Queue.unbounded<number>();
      const watching = yield* world.watch().pipe(
        Stream.runForEach(({ rebuilding }) =>
          rebuilding === null ? Effect.void : Queue.offer(revisions, rebuilding),
        ),
        Effect.forkScoped,
      );
      for (const width of ["40 mm", "45 mm", "50 mm"]) {
        world.undoVariable();
        world.changeVariable("width", width);
        yield* world.rebuilding("incomplete");
        assert.strictEqual(yield* Queue.take(revisions), world.draft().revision);
      }
      yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"));
      const sent = yield* world.sendAll;
      world.undoVariable();
      yield* world.built(true);
      yield* Deferred.succeed(release, undefined);
      const merged = yield* world.rested;
      yield* Fiber.interrupt(watching);
      assert.strictEqual(merged.batchId, sent.batchId);
      assert.strictEqual(merged.state._tag, "merged");
      assert.strictEqual(sizesIn(world)?.[0], "width 50 mm");
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(world.onshape.calls.filter(onBranch(world, isListRead)), 1);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
);

// A question just after Send can miss the click while its finished preview is
// checked. Chat must neither wait for Main nor keep a rejected plan as a receipt.
for (const rejected of [false, true]) {
  bigScenario(
    `Preview: chat sees the click during the Main read (rejected: ${rejected})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        yield* world.built();
        assert.strictEqual((yield* previewed(world))._tag, "ready");
        assert.isNull(yield* world.lastSend);
        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onshape.interfere({
          on: (call) => isTableRead(call) && call.path.includes(onshape.mainId),
          before: Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        });
        const click = yield* Effect.forkScoped(Effect.result(world.sendAll));
        yield* Deferred.await(waiting).pipe(Effect.timeout("3 seconds"));
        if (rejected) world.breakWorkingFile();
        else world.undoVariable();
        const during = yield* world.lastSend.pipe(
          Effect.timeout("1 second"),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        );
        const result = yield* Fiber.join(click);
        assert.strictEqual(during?.batch.state._tag, "draft");
        assert.strictEqual(during?.batch.plan.variableChanges?.[0]?.expression, "50 mm");
        assert.isNotEmpty(during?.variableStudios);
        if (rejected) {
          assert.strictEqual(result._tag, "Failure");
          assert.isNull(yield* world.lastSend);
          assert.isFalse(onshape.calls.some(isMerge));
        } else {
          assert.strictEqual(result._tag, "Success");
          assert.strictEqual((yield* world.rested).state._tag, "merged");
          assert.strictEqual((yield* world.lastSend)?.batch.state._tag, "merged");
          assert.lengthOf(onshape.calls.filter(isMerge), 1);
        }
      }),
  );
}

// A slow feature list must not serialize geometry. A picture must never stand in for
// checking other tabs, or make Send write the value and download the same faces twice.
bigScenario("Preview: a shared edit draws once and leaves the other tabs to Send", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addStudio(breaksSide);
    world.changeVariable();
    yield* world.built();
    const shown = yield* previewed(world);
    if (shown._tag !== "ready") return assert.fail(shown._tag);
    assert.isAtMost(onshape.calls.length, 8, onshape.calls.map((call) => call.path).join("\n"));
    assert.isFalse(onshape.calls.some(isTabsRead));
    assert.isFalse(onshape.calls.some(isAssemblyRead));
    assert.isFalse(onshape.calls.some(isListOf(SIDE)));
    assert.isEmpty(world.comparing.asked);
    const sent = yield* world.sendAll;
    assert.strictEqual(sent.batchId, shown.batchId);
    assert.isNull(sent.checkedBranch);
    const { state } = yield* world.rested;
    if (state._tag !== "failed") return assert.fail(state._tag);
    assert.strictEqual(state.failure._tag, "other-part-studio");
    assert.isTrue(onshape.calls.some(isListOf(SIDE)));
    assert.isFalse(onshape.calls.some(isMerge));
    assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
    assert.lengthOf(onshape.calls.filter(isFaces), 1);
  }),
);

for (const outcome of [
  "sent",
  "stop",
  "moved after stop",
  "branch moved",
  "wrong version",
  "broken",
] as const)
  bigScenario(`Preview: pinned studio lists, ${outcome}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const selected = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      onshape.addStudio(
        outcome === "broken" ? breaksSide : { tab: SIDE, name: "Side", uses: [SIZES] },
      );
      onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(selected, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      onshape.interfere({
        on: isListOf(SIDE),
        before: Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
        ...(outcome === "wrong version" && {
          answer: {
            status: 200,
            body: {
              features: [],
              featureStates: {},
              rollbackIndex: 0,
              isComplete: true,
              sourceMicroversion: onshape.main().microversion,
            },
          },
        }),
      });
      world.changeVariable();
      yield* world.built();
      const preview = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(selected).pipe(Effect.timeout("4 seconds"));
      assert.isFalse(onshape.calls.some(isListOf(SIDE)));
      const branch = onshape.branches()[0]!;
      yield* world.sendAll;
      yield* Deferred.await(reading).pipe(Effect.timeout("2 seconds"));
      const lists = () => onshape.calls.filter(isListOf(SIDE));
      assert.include(lists()[0]?.path, `/m/${branch.microversion}/`);
      const stopping = outcome === "stop" || outcome === "moved after stop";
      if (stopping) {
        if (outcome === "moved after stop")
          onshape.interfere({
            on: isListOf(SIDE),
            before: Effect.sync(() => onshape.editElsewhere(branch.id)),
          });
        yield* world.stopSend;
        yield* Deferred.await(cancelled).pipe(Effect.timeout("2 seconds"));
      }
      if (outcome === "branch moved") onshape.editElsewhere(branch.id);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(preview);
      assert.isFalse(onshape.calls.some(isMerge));
      if (outcome === "branch moved")
        yield* Deferred.await(cancelled).pipe(Effect.timeout("2 seconds"));
      yield* Deferred.succeed(finish, undefined);
      const { state } = yield* world.rested;
      if (outcome === "branch moved" || outcome === "moved after stop")
        assert.strictEqual(stopReason(state), "branch-changed");
      else if (outcome === "wrong version" || outcome === "broken") {
        assert.strictEqual(state._tag === "failed" && state.failure._tag, "other-part-studio");
        if (
          outcome === "broken" &&
          state._tag === "failed" &&
          state.failure._tag === "other-part-studio"
        )
          assert.strictEqual(state.failure.problems[0]?.reason, "Extrude too thin");
      } else assert.strictEqual(state._tag, outcome === "stop" ? "ready-to-merge" : "merged");
      assert.strictEqual(onshape.calls.some(isMerge), outcome === "sent");
      assert.lengthOf(lists(), outcome === "broken" || stopping ? 2 : 1);
    }),
  );

bigScenario("Send: pinned studio lists are bounded and errors follow tab order", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const full = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const tabs = [SIDE, COVER, OUTER, "4".repeat(24), "5".repeat(24)];
    let active = 0;
    let peak = 0;
    for (const [index, tab] of tabs.entries()) {
      onshape.addStudio({ ...breaksSide, name: "Plate " + index, tab });
      onshape.interfere({
        on: isListOf(tab),
        before: Effect.gen(function* () {
          peak = Math.max(peak, ++active);
          if (active === 3) yield* Deferred.succeed(full, undefined);
          if (index !== 1) yield* Deferred.await(release);
          active--;
        }),
      });
    }
    world.changeVariable();
    yield* world.sendAll;
    yield* Deferred.await(full).pipe(Effect.timeout("3 seconds"));
    yield* Deferred.succeed(release, undefined);
    const { state } = yield* world.rested;
    assert.strictEqual(peak, 3);
    assert.strictEqual(
      state._tag === "failed" && state.failure._tag === "other-part-studio" && state.failure.name,
      "Plate 0",
    );
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

// Neither a preview alone nor an unconfirmed write should scan other studios.
// Once Send joins, neither the selected studio nor its users may gate the other.
for (const outcome of ["sent", "stop", "broken", "unread", "branch moved", "main moved"] as const)
  bigScenario(`Preview: joined variable reads, ${outcome}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const uses = (call: OnshapeCall) => isTableRead(call) && isRead(SIDE)(call);
      const writing = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      if (outcome === "sent")
        onshape.interfere({
          on: isTableWrite,
          after: Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(written))),
        });
      const list = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const scanning = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      onshape.addStudio(
        outcome === "broken" ? breaksSide : { tab: SIDE, name: "Side", uses: [SIZES] },
      );
      onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(list, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      onshape.interfere({
        on: uses,
        before: Deferred.succeed(scanning, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
        ...(outcome === "unread" && { answer: { status: 403, body: {} } }),
      });
      world.changeVariable();
      yield* world.built();
      const preview = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(outcome === "sent" ? writing : list).pipe(Effect.timeout("4 seconds"));
      const branch = onshape.branches()[0]!;
      const version = branch.microversion;
      assert.isFalse(onshape.calls.some(isTabsRead));
      yield* world.sendAll;
      if (outcome === "sent") assert.isFalse(onshape.calls.some(isTabsRead));
      yield* Deferred.succeed(written, undefined);
      yield* Deferred.await(list).pipe(Effect.timeout("3 seconds"));
      const early = yield* Deferred.await(scanning).pipe(Effect.timeoutOption("1 second"));
      if (outcome === "stop") yield* world.stopSend;
      if (outcome === "branch moved") onshape.editElsewhere(branch.id);
      if (outcome === "main moved") onshape.editElsewhere(onshape.mainId);
      yield* Deferred.succeed(release, undefined);
      if (Option.isSome(early)) {
        yield* Fiber.join(preview);
        if (outcome !== "main moved") assert.isFalse(onshape.calls.some(isMerge));
      }
      yield* Deferred.succeed(finish, undefined);
      const { state } = yield* world.rested;
      assert.isTrue(Option.isSome(early), "the selected studio blocked the other variable reads");
      const scans = onshape.calls.filter(uses);
      assert.lengthOf(scans, outcome === "main moved" ? 2 : 1);
      if (outcome === "branch moved" || outcome === "main moved") {
        yield* Deferred.await(cancelled).pipe(Effect.timeout("2 seconds"));
        if (outcome === "branch moved") assert.strictEqual(stopReason(state), "branch-changed");
        else assert.notStrictEqual(scans[1]?.path, scans[0]?.path);
      } else if (outcome === "broken" || outcome === "unread")
        assert.strictEqual(state._tag === "failed" && state.failure._tag, "other-part-studio");
      else {
        assert.strictEqual(state._tag, outcome === "stop" ? "ready-to-merge" : "merged");
        assert.lengthOf(
          onshape.calls.filter((call) => listsParts(call) && call.path.includes(version)),
          1,
        );
      }
      if (outcome !== "main moved")
        assert.lengthOf(onshape.calls.filter(isMerge), outcome === "sent" ? 1 : 0);
    }),
  );

bigScenario("P1 P2 P4 joined Send reads Main during the preview rebuild", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const spans: string[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        if (!onshape.calls.some(isMerge)) spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const main = yield* Deferred.make<void>();
    onshape.interfere({
      on: isListRead,
      after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    onshape.interfere({
      on: (call) => isTableRead(call) && call.path.includes(onshape.mainId),
      before: Deferred.succeed(main, undefined).pipe(Effect.asVoid),
    });
    world.withLocalVariable();
    world.includeListVersions();
    world.changeVariable();
    yield* world.built();
    yield* Effect.forkScoped(previewed(world).pipe(Effect.withTracer(tracer)));
    yield* Deferred.await(started).pipe(Effect.timeout("4 seconds"));
    assert.isFalse(yield* Deferred.isDone(main));
    yield* world.sendAll.pipe(Effect.withTracer(tracer));
    const early = yield* Deferred.await(main).pipe(Effect.timeoutOption("1 second"));
    assert.isFalse(onshape.calls.some(isMerge));
    const history = yield* Deferred.make<void>();
    const computed = yield* Deferred.make<void>();
    onshape.interfere({ on: isHistoryRead, before: Deferred.await(history) });
    onshape.interfere({
      on: (call) => isTableRead(call) && isRead(world.draft().manifest!.source.elementId)(call),
      before: Deferred.succeed(computed, undefined).pipe(Effect.asVoid),
    });
    yield* Deferred.succeed(release, undefined);
    const alongside = yield* Deferred.await(computed).pipe(Effect.timeoutOption("2 seconds"));
    assert.isFalse(onshape.calls.some(isMerge));
    yield* Deferred.succeed(history, undefined);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    for (const name of ["CadBatches.verifyBranch", "CadBatches.findProblems"])
      assert.lengthOf(
        spans.filter((span) => span === name),
        1,
        name,
      );
    assert.isTrue(Option.isSome(alongside), "computed variables waited for history");
    assert.isTrue(Option.isSome(early), "Main waited for the branch feature list");
    assert.lengthOf(onshape.calls.filter(onBranch(world, isListRead)), 1);
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
  }),
);

for (const from of ["preview", "draft"] as const)
  bigScenario(
    `P3 P4 P5 Send from ${from} checks the assembly during the computed variable read`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const parts = yield* Deferred.make<void>();
        world.withLocalVariable();
        world.includeListVersions();
        world.changeVariable();
        world.comparing.before = NOT_HERE;
        const listed = (call: OnshapeCall) =>
          isTableRead(call) && isRead(world.draft().manifest!.source.elementId)(call);
        onshape.interfere({
          on: listed,
          before: Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
          answer: {
            status: 200,
            body: [
              { variableStudioReference: null, variables: [{ ...sizes[0]!, value: "50 mm" }] },
            ],
          },
        });
        if (from === "preview") {
          yield* world.built();
          assert.strictEqual((yield* previewed(world))._tag, "ready");
        }
        assert.isFalse(onshape.calls.some(listed));
        onshape.interfere({
          on: configuration,
          before: Deferred.succeed(parts, undefined).pipe(Effect.asVoid),
        });
        yield* world.sendAll;
        yield* Deferred.await(reading).pipe(Effect.timeout("3 seconds"));
        const early = yield* Deferred.await(parts).pipe(Effect.timeoutOption("1 second"));
        assert.isFalse(onshape.calls.some(isMerge));
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual((yield* world.rested).state._tag, "merged");
        yield* world.refreshed;
        assert.isTrue(Option.isSome(early), "assembly waited for the studio's variables");
        assert.lengthOf(onshape.calls.filter(listed), 1);
        assert.strictEqual(
          world.lastSent()?.merged?.tabs[0]?.variableTables?.[0]?.variables[0]?.value,
          "50 mm",
        );
      }),
  );

// A preview in progress at the click should draw before a slow feature list.
// Conversely, without a possible comparison, its slow mesh must not block Main.
for (const slow of ["features", "shape"] as const) {
  bigScenario(`Preview: joined Send with slow ${slow} lets the other finish`, (world) =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const pause = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      world.changeVariable();
      world.comparing.before = NOT_HERE;
      yield* world.built();
      world.onshape.interfere({
        on: slow === "shape" ? isFaces : isListRead,
        before: Deferred.succeed(waiting, undefined).pipe(
          Effect.andThen(Deferred.await(pause)),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
      });
      const drawing = yield* Effect.forkScoped(
        world.watch().pipe(
          Stream.filter((item) => item.preview?._tag === "ready"),
          Stream.runHead,
        ),
      );
      yield* Deferred.await(waiting).pipe(Effect.timeout("3 seconds"));
      const sent = yield* world.sendAll;
      yield* Effect.gen(function* () {
        if (slow === "shape") {
          yield* world.refreshed;
          yield* Deferred.await(cancelled);
          assert.isNull(world.shape());
        } else {
          const shown = Option.getOrThrow(yield* Fiber.join(drawing)).preview;
          if (shown?._tag !== "ready") return assert.fail("no early drawing");
          assert.strictEqual(shown.batchId, sent.batchId);
          assert.isFalse(world.onshape.calls.some(isMerge));
        }
      }).pipe(Effect.timeout("4 seconds"), Effect.ensuring(Deferred.succeed(pause, undefined)));
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      assert.lengthOf(world.onshape.calls.filter(onBranch(world, isListRead)), 1);
    }),
  );
}

// The next edit can be a return to the old base. It needs the checked sizes
// immediately. A late first drawing must not replace the next batch's.
for (const next of ["Send", "restart", "restart during Send"] as const)
  bigScenario(`Send publishes checked sizes before the panel mesh arrives, then ${next}`, (world) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const watching = yield* Deferred.make<void>();
      const claimed = yield* Deferred.make<ReturnType<NonNullable<CheckedMerge["takeModel"]>>>();
      world.beforeSync(() => {
        const pending = world.lastSent()?.merged?.takeModel?.();
        if (pending) Deferred.doneUnsafe(claimed, Effect.succeed(pending));
      });
      world.includeListVersions();
      world.changeVariable();
      world.comparing.before = NOT_HERE;
      yield* world.rebuilding();
      yield* Effect.forkScoped(
        world.watch().pipe(Stream.runForEach(() => Deferred.succeed(watching, undefined))),
      );
      yield* Deferred.await(watching);
      world.onshape.interfere({
        on: isFaces,
        after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* world.sendAll;
      yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
      yield* world.refreshed.pipe(Effect.timeout("4 seconds"));
      const first = yield* Deferred.await(claimed).pipe(Effect.timeout("1 second"));
      const checked = world.lastSent()?.merged;
      assert.strictEqual(checked?.microversionId, world.onshape.main().microversion);
      assert.strictEqual(checked?.variableStudios[0]?.variables[0]?.value, "50 mm, worked out");
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      world.changeVariable("width", "42 mm");
      world.comparing.missingBase = true;
      if (next === "restart") {
        const edited = world.draft();
        yield* turnsForWeaver(world);
        world.onRestart(Stream.make(owner));
        yield* world.restart;
        yield* turnsForWeaver(world);
        assert.deepEqual(world.draft(), edited);
        assert.strictEqual(world.resumed(), 1);
        assert.strictEqual(world.resumedShapes(), 1);
        return;
      }
      // The next click and its reads can start, but its drawing and decision
      // need the original that the first download is about to supply.
      const second = yield* Deferred.make<void>();
      world.onshape.interfere({ on: isFaces, after: Deferred.succeed(second, undefined) });
      const sent = yield* world.sendAll;
      yield* Deferred.await(second).pipe(Effect.timeout("4 seconds"));
      yield* turnsForWeaver(world);
      assert.isNull(world.shape());
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
      if (next === "restart during Send") {
        // The second Send has replaced the first one's recovery record.
        world.comparing.check = differsAt("Derived");
        world.onRestart(Stream.make(owner));
        yield* world.restart;
        yield* turnsForWeaver(world);
        yield* world.apply;
        const after = yield* world.rested;
        assert.strictEqual(world.resumedShapes(), 1);
        assert.deepEqual(
          after.state._tag === "ready-to-merge" && after.state.shape,
          differsAt("Derived"),
        );
        assert.notProperty(after, "agreed");
        assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
        return;
      }
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(yield* first.ready, "what Onshape rebuilt");
      world.comparing.missingBase = false;
      world.comparing.before = null;
      world.comparing.check = differsAt("Derived");
      yield* first.release;
      const stopped = yield* world.rested;
      assert.strictEqual(stopped.state._tag, "ready-to-merge");
      assert.strictEqual(stopped.asks?.reason, "shape-differs");
      assert.notProperty(stopped, "agreed");
      assert.strictEqual(world.shape()?.batchId, sent.batchId);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
  );

// When a panel is watching, Send can win the race with the worker. The shape
// and the feature list can finish in either order. Neither may delay the other.
for (const slow of ["features", "shape"] as const) {
  bigScenario(`Preview: watched Send draws beside the check with slow ${slow}`, (world) =>
    Effect.gen(function* () {
      const pause = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const watching = yield* Deferred.make<void>();
      world.changeVariable();
      world.comparing.before = NOT_HERE;
      yield* world.rebuilding();
      const listener = yield* Effect.forkScoped(
        world.watch().pipe(
          Stream.tap(() => Deferred.succeed(watching, undefined)),
          Stream.filter((item) => item.preview?._tag === "ready"),
          Stream.runHead,
        ),
      );
      yield* Deferred.await(watching);
      world.onshape.interfere({
        on: isFaces,
        before: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(
            slow === "shape"
              ? Deferred.await(pause).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                )
              : Effect.void,
          ),
        ),
      });
      if (slow === "features")
        world.onshape.interfere({ on: isListRead, after: Deferred.await(pause) });
      const sent = yield* world.sendAll;
      yield* Effect.gen(function* () {
        yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
        if (slow === "features") {
          const shown = Option.getOrThrow(yield* Fiber.join(listener)).preview;
          if (shown?._tag !== "ready") return assert.fail("missing branch drawing");
          assert.strictEqual(shown.batchId, sent.batchId);
          assert.strictEqual(shown.draftRevision, sent.plan.draftRevision);
          assert.strictEqual(shown.microversionId, world.shape()?.microversionId);
          assert.notStrictEqual((yield* world.previewStatus())?._tag, "ready");
          assert.isFalse(world.onshape.calls.some(isMerge));
        } else {
          yield* world.refreshed;
          yield* Deferred.await(cancelled);
          assert.isNull(world.shape());
          assert.isTrue(world.onshape.calls.some(isMerge));
        }
      }).pipe(Effect.timeout("5 seconds"), Effect.ensuring(Deferred.succeed(pause, undefined)));
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
    }),
  );
}

// Send can start before the local worker asks for a preview. The panel still needs
// this draft's checked shape before Main refreshes, without a second workspace.
bigScenario("Preview: Send starts before the local worker finishes", (world) =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.changeVariable();
    yield* world.rebuilding();
    world.onshape.interfere({
      on: isMerge,
      before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    const sent = yield* world.sendAll;
    yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
    yield* world.built();
    const states = yield* world
      .watch()
      .pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.timeout("3 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
    const checked = states.at(-1)?.preview;
    if (checked?._tag !== "ready") return assert.fail(checked?._tag ?? "no checked drawing");
    assert.strictEqual(checked.batchId, sent.batchId);
    assert.strictEqual(checked.draftRevision, sent.plan.draftRevision);
    assert.strictEqual(checked.microversionId, world.shape()?.microversionId);
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
    assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
  }),
);

for (const first of ["preview", "send"] as const) {
  bigScenario(`Preview: one branch when the first ${first} save is slow`, (world) =>
    Effect.gen(function* () {
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const creating = yield* Deferred.make<void>();
      world.holdSave(
        first === "preview",
        Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      world.onshape.interfere({
        on: isCreateBranch,
        before: Deferred.succeed(creating, undefined).pipe(Effect.asVoid),
      });
      world.changeVariable();
      yield* world.built();
      const start = Effect.forkScoped(previewed(world));
      const preview = first === "preview" ? yield* start : null;
      const send = first === "send" ? yield* Effect.forkScoped(world.sendAll) : null;
      const settle = Effect.gen(function* () {
        yield* Deferred.await(saving).pipe(Effect.timeout("4 seconds"));
        if (preview) {
          yield* world.sendAll.pipe(Effect.timeout("2 seconds"));
          return preview;
        }
        const listener = yield* start;
        // A preview starts after a 650 ms pause. Give it time to try while
        // the first Send has not yet published the state on disk.
        yield* Deferred.await(creating).pipe(Effect.timeoutOption("1500 millis"));
        return listener;
      });
      const listener = yield* settle.pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      if (send) yield* Fiber.join(send);
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      yield* Fiber.interrupt(listener);
      assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(world.onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
  );
}

bigScenario(
  "Preview: a failed initial save leaves the previous preview under its own lock",
  (world) =>
    Effect.gen(function* () {
      world.changeVariable();
      yield* world.built();
      assert.strictEqual((yield* previewed(world))._tag, "ready");
      const previous = world.onshape.branches()[0]!;
      world.undoVariable();
      world.changeVariable("width", "60 mm");
      yield* world.built();
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.holdSave(
        true,
        Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
        true,
      );
      const listener = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(saving).pipe(Effect.timeout("4 seconds"));
      yield* world.sendAll.pipe(
        Effect.timeout("2 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      assert.strictEqual((yield* Fiber.join(listener))._tag, "unavailable");
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      assert.strictEqual(sizesIn(world)?.[0], "width 60 mm");
      assert.isDefined(world.onshape.workspace(previous.id));
    }),
);

for (const changed of ["revision", "source", "file"] as const) {
  bigScenario(
    `Preview: a changed ${changed} while waiting for actions prevents a stale write`,
    (world) =>
      Effect.gen(function* () {
        world.changeVariable();
        yield* world.built();
        const building = yield* Deferred.make<void>();
        const running = yield* Effect.forkScoped(
          world.watch().pipe(
            Stream.dropWhile(({ preview }) => preview?._tag !== "building"),
            Stream.tap(() => Deferred.succeed(building, undefined)),
            Stream.drop(1),
            Stream.runHead,
          ),
        );
        // Skip the saved picture lookup on open. Change the draft during the
        // workspace lookup, after the preview has read the original revision.
        yield* Deferred.await(building).pipe(Effect.timeout("3 seconds"));
        yield* world
          .duringPreviewLookup(() => {
            if (changed === "revision") world.undoVariable();
            if (changed === "source") world.selectClean(SIDE);
            if (changed === "file") world.breakWorkingFile();
          })
          .pipe(Effect.timeout("4 seconds"));
        yield* Fiber.join(running).pipe(Effect.timeout("3 seconds"));
        assert.isFalse(world.onshape.calls.some(isCreateBranch));
        assert.isFalse(world.onshape.calls.some(isTableWrite));
      }),
  );
}

for (const [problem, stop, foreign] of [
  ["foreign edit after reading", true, true],
  ["foreign edit before reading", false, true],
  ["lost write reply", true, false],
  ["lost write reply and failed cleanup", true, false],
  ["lost write reply and fresh send", false, false],
] as const) {
  bigScenario(`Preview: keep the unverified branch visible after a ${problem}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const hold = Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      onshape.interfere({
        on: foreign ? isListRead : isTableWrite,
        ...(problem === "foreign edit before reading" ? { before: hold } : { after: hold }),
        ...(!foreign && { lose: "answer" as const }),
      });
      world.changeVariable();
      yield* world.built();
      const listener = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      const branch = onshape.branches()[0]!;
      yield* world.sendAll;
      if (stop) yield* world.stopSend;
      if (foreign) onshape.editElsewhere(branch.id);
      if (problem === "lost write reply and failed cleanup")
        onshape.interfere({
          on: onBranch(world, isVersionRead),
          answer: { status: 503, body: {} },
        });
      yield* Deferred.succeed(release, undefined);
      const current = yield* world.rested;
      yield* Fiber.interrupt(listener);
      if (!stop && !foreign) {
        assert.strictEqual(current.state._tag, "merged");
        assert.deepStrictEqual(current.replacedBranchIds, [branch.id]);
        assert.lengthOf(onshape.calls.filter(isMerge), 1);
        assert.lengthOf(onshape.calls.filter(isTableWrite), 2);
        assert.isDefined(onshape.workspace(branch.id));
        yield* world.discard;
        return assert.isEmpty(onshape.branches());
      }
      assert.strictEqual(current.state._tag, "failed");
      assert.strictEqual(current.branchWorkspaceId, branch.id);
      assert.isUndefined(current.agreed);
      assert.lengthOf(onshape.branches(), 1);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      assert.isFalse(onshape.calls.some(isMerge));
      yield* world.restart;
      assert.strictEqual((yield* world.read)?.branchWorkspaceId, branch.id);
      yield* world.discard;
      assert.isEmpty(onshape.branches());
    }),
  );
}

// Hold the real preview across the click. A later local edit cannot change either
// the branch we take or the values a fresh Send writes if the preview breaks.
for (const [stage, on] of [
  ["creation", isCreateBranch],
  [
    "workspace list",
    (call: OnshapeCall) => call.method === "GET" && call.path.endsWith("/workspaces"),
  ],
  ["write", isTableWrite],
  ["read", isListRead],
] as const) {
  for (const outcome of [
    "later edit",
    "invalid edit",
    "stale version",
    "stop",
    "stop failed preview",
    "stop failed check",
    "stop foreign edit",
    "failed preview",
    "different draft",
    "changed main",
    "wrong row",
  ] as const) {
    bigScenario(`Preview: early click at ${stage}, ${outcome}`, (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onshape.interfere({
          on,
          before: Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
          ...((outcome === "failed preview" || outcome === "stop failed preview") && {
            answer: { status: outcome === "failed preview" ? 503 : 403, body: {} },
          }),
        });
        world.keepLaterEdits();
        world.changeVariable();
        yield* world.built();
        const preview = yield* Effect.forkScoped(previewed(world));
        yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
        const change = () => {
          world.undoVariable();
          world.changeVariable("width", "60 mm");
        };
        if (outcome === "different draft") change();
        const sent = yield* world.sendAll.pipe(Effect.timeout("2 seconds"));
        assert.strictEqual((yield* world.read)?.batchId, sent.batchId);
        if (outcome.startsWith("stop")) {
          yield* world.stopSend;
          change();
        }
        if (outcome === "invalid edit") world.breakWorkingFile();
        if (outcome === "stale version")
          onshape.interfere({
            on: onBranch(world, isVersionRead),
            answer: { status: 200, body: { microversion: onshape.main().microversion } },
          });
        if (outcome === "later edit" || outcome === "failed preview") change();
        if (outcome === "changed main")
          onshape.editTable(onshape.mainId, SIZES, (rows) =>
            rows.map((row) => (row.name === "width" ? { ...row, expression: "55 mm" } : row)),
          );
        if (
          outcome === "wrong row" ||
          outcome === "stop failed check" ||
          outcome === "stop foreign edit"
        ) {
          let reads = 0;
          const variables = sizes.map((row) => ({
            ...row,
            expression: "97 mm",
            value: "worked out",
          }));
          onshape.interfere({
            on: (call) => onBranch(world, isTableRead)(call) && ++reads === 2,
            ...(outcome === "stop foreign edit" && {
              after: Effect.sync(() => onshape.editElsewhere(onshape.branches()[0]!.id)),
            }),
            answer: { status: 200, body: [{ variableStudioReference: null, variables }] },
          });
        }
        yield* Deferred.succeed(release, undefined);
        const { state } = yield* world.rested;
        yield* Fiber.interrupt(preview);
        const writes = onshape.calls.filter(isTableWrite);
        assert.strictEqual(new Set(writes.map(({ path }) => path)).size, writes.length);
        const merged =
          !outcome.startsWith("stop") && !["changed main", "wrong row"].includes(outcome);
        assert.lengthOf(onshape.calls.filter(isMerge), merged ? 1 : 0, describeState(state));
        if (merged) {
          assert.strictEqual(state._tag, "merged", describeState(state));
          yield* world.refreshed;
          assert.strictEqual(
            sizesIn(world)?.[0],
            outcome === "different draft" ? "width 60 mm" : "width 50 mm",
          );
        }
        if (outcome === "failed preview" || outcome === "different draft") {
          assert.lengthOf(onshape.calls.filter(isCreateBranch), 2);
        } else if (outcome !== "changed main") {
          assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
          if (outcome.startsWith("stop")) {
            const current = (yield* world.read)!;
            assert.isUndefined(current.agreed);
            if (outcome === "stop") {
              assert.strictEqual(state._tag, "ready-to-merge", describeState(state));
              assert.lengthOf(onshape.branches(), 1);
              assert.strictEqual(current.branchWorkspaceId, onshape.branches()[0]!.id);
              assert.isNotNull(current.checkedBranch);
              assert.isDefined(current.checkedModelId);
              yield* world.discard;
            }
            if (outcome === "stop foreign edit") {
              assert.lengthOf(onshape.branches(), 1);
              assert.strictEqual(current.branchWorkspaceId, onshape.branches()[0]!.id);
            } else assert.isEmpty(onshape.branches());
            assert.strictEqual(world.draft().variableChanges[0]?.expression, "60 mm");
          } else {
            assert.lengthOf(writes, 1);
            assert.lengthOf(onshape.calls.filter(onBranch(world, isListRead)), 1);
          }
        }
        if (outcome === "changed main")
          assert.strictEqual(state._tag, "conflicted", describeState(state));
        if (outcome === "wrong row") assert.strictEqual(stopReason(state), "unexpected-result");
      }),
    );
  }
}

bigScenario(
  "Preview: restart while Send waits for the picture retires the unclaimed branch",
  (world) =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const deleted = yield* Deferred.make<void>();
      const { onshape } = world;
      onshape.interfere({
        on: isListRead,
        before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      });
      onshape.interfere({
        on: isDeleteBranch,
        after: Deferred.succeed(deleted, undefined).pipe(Effect.asVoid),
      });
      world.changeVariable();
      yield* world.built();
      const preview = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      yield* world.sendAll;
      yield* Fiber.interrupt(preview);
      yield* world.restart;
      assert.isUndefined((yield* world.read)?.agreed);
      yield* Deferred.await(deleted).pipe(Effect.timeout("3 seconds"));
      assert.isEmpty(onshape.branches());
      assert.isFalse(onshape.calls.some(isMerge));
    }),
);

// A click while the exact feature list is in flight must publish a stoppable Send
// without writing twice. A branch edit in the meantime must still stop the merge.
for (const during of ["unchanged", "branch changed"] as const) {
  bigScenario(`Preview: Send joins a pending list, ${during}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      world.changeVariable();
      yield* world.built();
      const result = yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
      const sent = yield* world.sendAll.pipe(Effect.timeout("2 seconds"));
      const branch = onshape.branches()[0]!;
      assert.strictEqual((yield* world.read)?.batchId, sent.batchId);
      if (during === "branch changed") onshape.editElsewhere(branch.id);
      yield* Deferred.succeed(release, undefined);
      const shown = yield* Fiber.join(result);
      const { state, checkedModelId } = yield* world.rested;
      if (during === "branch changed") assert.strictEqual(shown._tag, "unavailable");
      else {
        if (shown._tag !== "ready") return assert.fail(shown._tag);
        assert.strictEqual(sent.batchId, shown.batchId);
        assert.strictEqual(checkedModelId, shown.modelId);
      }
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(onshape.calls.filter(isMerge), during === "unchanged" ? 1 : 0);
      if (during === "branch changed") {
        assert.strictEqual(state._tag, "failed");
        assert.isDefined(onshape.workspace(branch.id));
      } else {
        assert.strictEqual(state._tag, "merged");
        assert.lengthOf(onshape.calls.filter(onBranch(world, isListRead)), 1);
      }
    }),
  );
}

// A late Stop rechecks the branch for manual Merge. Downloading a second mesh
// with different detail would invalidate the drawing that is already on screen.
for (const slow of [false, true]) {
  bigScenario(
    `Preview: late Stop keeps the ${slow ? "unfinished" : "finished"} Send drawing`,
    (world) =>
      Effect.gen(function* () {
        world.changeVariable();
        world.comparing.before = NOT_HERE;
        yield* world.rebuilding();
        const watching = yield* Deferred.make<void>();
        const pause = yield* Deferred.make<void>();
        const listener = yield* Effect.forkScoped(
          world.watch().pipe(
            Stream.tap(() => Deferred.succeed(watching, undefined)),
            Stream.filter((item) => item.preview?._tag === "ready"),
            Stream.runHead,
          ),
        );
        yield* Deferred.await(watching);
        if (slow) world.onshape.interfere({ on: isFaces, before: Deferred.await(pause) });
        beforeMerge(
          world,
          Effect.gen(function* () {
            if (!slow) yield* Fiber.join(listener);
            yield* Effect.forkDetach(Effect.exit(world.stopSend), { startImmediately: true });
          }),
        );
        yield* world.sendAll;
        yield* world.latest.pipe(
          Stream.filter((batch) => !!batch?.isUnseen && batch.state._tag === "checking"),
          Stream.runHead,
          Effect.timeout("3 seconds"),
          Effect.ensuring(Deferred.succeed(pause, undefined)),
        );
        const shown = Option.getOrThrow(yield* Fiber.join(listener)).preview;
        if (shown?._tag !== "ready") return assert.fail("lost Send drawing");
        const checked = yield* waits(world, "ready-to-merge");
        assert.strictEqual(checked.checkedModelId, shown.modelId);
        assert.strictEqual(checked.checkedBranch, shown.microversionId);
        assert.lengthOf(world.onshape.calls.filter(isFaces), 1);
        yield* world.merge;
        yield* world.refreshed;
        assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
      }),
  );
}

// Failed model retention must release the waiting Send. Stop during its last check
// still needs a shape when the comparison had no local model to use.
bigScenario("Preview: late Stop after a failed handoff brings the shape back", (world) =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.onshape.interfere({
      on: isListRead,
      after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    world.changeVariable();
    world.comparing.before = NOT_HERE;
    world.failKeeping();
    yield* world.built();
    const showing = yield* Effect.forkScoped(previewed(world));
    yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
    yield* world.sendAll;
    beforeMerge(
      world,
      world.stopSend.pipe(
        Effect.exit,
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      ),
    );
    yield* Deferred.succeed(release, undefined);
    assert.strictEqual((yield* Fiber.join(showing))._tag, "unavailable");
    yield* world.latest.pipe(
      Stream.filter((batch) => batch?.state._tag === "ready-to-merge" && world.shape() !== null),
      Stream.runHead,
      Effect.timeout("3 seconds"),
    );
    yield* waits(world, "ready-to-merge");
    assert.lengthOf(world.onshape.calls.filter(isCreateBranch), 1);
    assert.lengthOf(world.shapesSaved, 2);
  }),
);

bigScenario("Preview: the picture starts while the feature states are still coming", (world) =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const drawing = yield* Deferred.make<void>();
    world.onshape.interfere({
      on: isFaces,
      before: Effect.asVoid(Deferred.succeed(drawing, undefined)),
    });
    world.onshape.interfere({
      on: isListRead,
      after: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    world.changeVariable();
    yield* world.built();
    const result = yield* Effect.forkScoped(previewed(world));
    yield* Deferred.await(waiting).pipe(Effect.timeout("4 seconds"));
    const started = yield* Deferred.await(drawing).pipe(Effect.timeoutOption("2 seconds"));
    yield* Deferred.succeed(release, undefined);
    assert.strictEqual((yield* Fiber.join(result))._tag, "ready");
    assert.isTrue(Option.isSome(started));
  }),
);

const derivedFrom = (features: ReadonlyArray<OnshapeFeature>) =>
  JSON.stringify(features.find(({ featureId }) => featureId === "Derived")?.parameters);
const failureOf = ({ state }: CadBatch) =>
  state._tag === "failed" && state.failure._tag === "stopped" ? state.failure : null;
/** The time that Weaver gives Onshape is over at its next look of this kind. */
const runOutOfTime = ({ onshape, passTime }: World, on: (call: OnshapeCall) => boolean) => {
  let looks = 0;
  onshape.interfere({
    on: (call) => on(call) && ++looks === 2,
    before: Effect.sync(() => passTime(21_000)),
  });
};
const onBranch =
  (world: World, is: (call: OnshapeCall) => boolean) =>
  (call: OnshapeCall): boolean =>
    is(call) && !call.path.includes(world.onshape.mainId);

const rebuildRead = (call: OnshapeCall) =>
  isListRead(call) || isFaces(call) || call.path.endsWith("/parts");
tableScenario("Size Send: S16 S17 S18 a newer preview waits for the receipt only", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.keepLaterEdits();
    world.serializeDesktopWrites(yield* Semaphore.make(1));
    const reading = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const previewWrite = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const drawing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    world.pauseDrawing(
      Deferred.succeed(drawing, undefined).pipe(Effect.andThen(Deferred.await(finish))),
    );
    // The branch's first table read runs outside the desktop apply queue.
    onshape.interfere({
      on: onBranch(world, isTableRead),
      after: Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    });
    onshape.interfere({
      on: (call) => isTableWrite(call) && JSON.stringify(call).includes("48 mm"),
      before: Deferred.succeed(previewWrite, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      ),
    });
    world.changeVariable("width", "60 mm");
    yield* world.built(true);
    yield* world.sendAll;
    yield* Deferred.await(reading).pipe(Effect.timeout("3 seconds"));
    world.undoVariable();
    world.changeVariable("width", "48 mm");
    yield* world.built();
    const pending = yield* Effect.forkScoped(world.preview());
    // Prove the preview reached the document lock while Send was still reading.
    yield* world
      .duringPreviewLookup(() => onshape.events.push("Preview: looking up the workspace for 48 mm"))
      .pipe(Effect.timeout("3 seconds"));
    yield* Deferred.await(previewWrite).pipe(Effect.timeoutOption("1 second"));
    yield* Deferred.succeed(resume, undefined);
    const receipt = yield* world.rested.pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.ensuring(Deferred.succeed(release, undefined)),
    );
    assert.strictEqual(
      Option.getOrNull(receipt)?.state._tag,
      "merged",
      JSON.stringify(onshape.events),
    );
    yield* world.refreshed;
    yield* Deferred.await(drawing).pipe(Effect.timeout("3 seconds"));
    // The old request is stale. The preview of the rebased edit may proceed
    // even though the previous robot is still downloading.
    const ready = yield* Fiber.join(pending).pipe(
      Effect.tap(() => Effect.sync(() => assert.lengthOf(onshape.calls.filter(isTableWrite), 1))),
      Effect.andThen(world.built()),
      Effect.andThen(Effect.suspend(() => previewed(world))),
      Effect.timeoutOption("3 seconds"),
      Effect.ensuring(Deferred.succeed(finish, undefined)),
    );
    assert.strictEqual(sizesIn(world)?.[0], "width 60 mm");
    assert.strictEqual(world.draft().variableChanges[0]?.expression, "48 mm");
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
    assert.strictEqual(Option.getOrNull(ready)?._tag, "ready", JSON.stringify(onshape.events));
    assert.isTrue(yield* Deferred.isDone(previewWrite));
    assert.lengthOf(onshape.calls.filter(isTableWrite), 2);
  }),
);
for (const late of ["branch rows", "Main rows", "Main tip"] as const)
  tableScenario(`Size Send: S1 S2 confirm ${late} before reporting success`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.includeListVersions();
      world.changeVariable();
      yield* world.built(true);
      const read = (call: OnshapeCall) =>
        late === "branch rows"
          ? onBranch(world, isTableRead)(call)
          : call.path.includes(onshape.mainId) &&
            (late === "Main tip" ? isVersionRead(call) : isTableRead(call));
      onshape.answerLate(read, 1);
      yield* world.sendAll;
      const batch = yield* world.rested;
      assert.strictEqual(batch.state._tag, "merged", describeState(batch.state));
      const calls = onshape.calls;
      const merge = calls.findIndex(isMerge);
      assert.isAbove(merge, calls.findIndex(isTableWrite));
      const end = calls.findIndex(rebuildRead);
      assert.isTrue(end < 0 || end > merge, JSON.stringify(onshape.events));
      const checked = calls.slice(
        late === "branch rows" ? calls.findIndex(isTableWrite) + 1 : merge + 1,
        late === "branch rows" ? merge : end < 0 ? undefined : end,
      );
      assert.isAtLeast(checked.filter(read).length, 2);
      assert.isOk(batch.checkedBranch);
      assert.isNotOk(batch.checkedModelId);
      assert.deepEqual(sizesIn(world), newSizes);
      assert.lengthOf(calls.filter(isMerge), 1);
      yield* world.refreshed;
      assert.strictEqual(world.lastSent()?.readBackSizesAt, onshape.main().microversion);
      assert.isUndefined(world.lastSent()?.merged);
    }),
  );
tableScenario("Size Send: S20 S22 share the selected rebuild before the sibling scan", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.includeListVersions();
    world.changeVariable();
    yield* world.built(true);
    const scanning = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.interfere({
      on: isMerge,
      after: Effect.sync(() => onshape.forceState("Boss", "ERROR")),
    });
    onshape.interfere({
      on: (call) => onshape.calls.some(isMerge) && call.path.endsWith("/elements"),
      before: Deferred.succeed(scanning, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    yield* world.sendAll;
    const receipt = yield* world.rested;
    assert.strictEqual(receipt.state._tag, "merged");
    yield* Deferred.await(scanning).pipe(Effect.timeout("3 seconds"));
    yield* world.refreshed;
    const read = world.lastSent()?.sizeFeatures;
    assert.isDefined(read);
    const list = yield* read!.pipe(Effect.timeout("1 second"));
    assert.include(Object.values(list.featureStatuses), "ERROR");
    assert.strictEqual(list.libraryVersion, 3200);
    assert.strictEqual((yield* world.sizeProblem).batchId, receipt.batchId);
    const pinned = onshape.calls.filter(
      (call) => isListRead(call) && call.path.includes(`/m/${onshape.main().microversion}/`),
    );
    assert.lengthOf(pinned, 1);
    yield* Deferred.succeed(release, undefined);
  }),
);
tableScenario(
  "Size Send: S22 resume the drawing without repeating the merge or losing edits",
  (world) =>
    Effect.gen(function* () {
      world.includeListVersions();
      world.pauseDrawing(Effect.never);
      world.changeVariable();
      yield* world.built(true);
      yield* world.sendAll;
      yield* world.refreshed;
      world.changeVariable("width", "42 mm");
      const edited = world.draft();
      world.comparing.missingBase = true;
      world.onRestart(Stream.make(owner));
      yield* world.restart;
      yield* turnsForWeaver(world);
      assert.strictEqual(world.resumedShapes(), 1);
      assert.deepEqual(world.draft(), edited);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
);
tableScenario(
  "Size Send: S23 retry a failed drawing once on restart without another merge",
  (world) =>
    Effect.gen(function* () {
      world.includeListVersions();
      const failed = yield* Deferred.make<void>();
      world.pauseDrawing(
        Effect.sync(() => {
          world.comparing.missingBase = true;
          world.comparing.failedDrawing = failed;
        }),
      );
      world.changeVariable();
      yield* world.built(true);
      yield* world.sendAll;
      yield* world.refreshed;
      yield* Deferred.await(failed).pipe(Effect.timeout("3 seconds"));
      yield* turnsForWeaver(world);
      assert.isTrue(world.comparing.missingBase);
      assert.isEmpty(world.onshape.branches());
      world.changeVariable("width", "42 mm");
      const edited = world.draft();
      world.onRestart(Stream.make(owner));
      yield* world.restart;
      yield* turnsForWeaver(world);
      assert.isFalse(world.comparing.missingBase);
      assert.strictEqual(world.resumedShapes(), 2);
      yield* world.restart;
      yield* turnsForWeaver(world);
      assert.strictEqual(world.resumed(), 1);
      assert.deepEqual(world.draft(), edited);
      assert.lengthOf(world.onshape.calls.filter(isMerge), 1);
    }),
);
tableScenario("Size Send: S20 restart during the pinned read shares its replacement", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.includeListVersions();
    world.changeVariable();
    yield* world.built(true);
    const reading = yield* Deferred.make<void>();
    const importing = yield* Deferred.make<void>();
    world.pauseImport(Deferred.succeed(importing, undefined).pipe(Effect.andThen(Effect.never)));
    onshape.interfere({
      on: (call) => onshape.calls.some(isMerge) && isListRead(call),
      before: Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
    });
    yield* world.sendAll;
    yield* Deferred.await(reading).pipe(Effect.timeout("3 seconds"));
    yield* Deferred.await(importing).pipe(Effect.timeout("3 seconds"));
    world.pauseImport(Effect.void);
    world.onRestart(Stream.make(owner));
    const start = onshape.calls.length;
    yield* world.restart;
    yield* world.refreshed.pipe(Effect.timeout("3 seconds"));
    const shared = world.lastSent()?.sizeFeatures;
    assert.isDefined(shared);
    yield* shared!;
    assert.lengthOf(onshape.calls.slice(start).filter(isListRead), 1);
    assert.lengthOf(onshape.calls.filter(isMerge), 1);
  }),
);
for (const invalid of ["version", "API", "partial"] as const)
  tableScenario(`Size Send: S21 reject a mismatched pinned list (${invalid})`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.includeListVersions();
      world.changeVariable();
      yield* world.built(true);
      const before = onshape.main().microversion;
      for (let attempt = 0; attempt < 3; attempt++)
        onshape.interfere({
          on: (call) => onshape.calls.some(isMerge) && isListRead(call),
          answer: () => ({
            status: 200,
            headers: { "x-api-version": invalid === "API" ? "v16" : "v17" },
            body: {
              sourceMicroversion: invalid === "version" ? before : onshape.main().microversion,
              features: [],
              rollbackIndex: 0,
              featureStates: {},
              isComplete: invalid !== "partial",
            },
          }),
        });
      yield* world.sendAll;
      yield* world.refreshed;
      const shared = world.lastSent()?.sizeFeatures;
      assert.isDefined(shared);
      const failure = yield* Effect.flip(shared!);
      assert.strictEqual(
        failure._tag,
        invalid === "API" ? "OnshapeVersionMismatchError" : "OnshapeUnavailableError",
      );
      assert.lengthOf(onshape.calls.filter(isMerge), 1);
    }),
  );
tableScenario("Size Send: S2 never merge a write the table still lacks", (world) =>
  Effect.gen(function* () {
    const read = onBranch(world, isTableRead);
    world.changeVariable();
    yield* world.built(true);
    world.onshape.answerLate(read, Infinity);
    runOutOfTime(world, (call) => read(call) && world.onshape.calls.some(isTableWrite));
    yield* world.sendAll;
    yield* world.rested;
    assert.isFalse(world.onshape.calls.some(isMerge));
  }),
);
for (const reason of ["unknown", "units", "features", "stale picture"] as const)
  tableScenario(`Size Send: S3 S8 still check first for ${reason}`, (world) =>
    Effect.gen(function* () {
      if (reason === "stale picture") yield* world.built(true);
      world.changeVariable("width", reason === "units" ? "50 deg" : "50 mm");
      if (reason === "features") world.change(setValue("Boss", "depth", "9 mm"));
      if (reason !== "stale picture") yield* world.built(reason !== "unknown");
      yield* world.sendAll;
      yield* world.rested;
      const { calls } = world.onshape;
      assert.isTrue(
        calls.some(isListRead) &&
          (!calls.some(isMerge) || calls.findIndex(isListRead) < calls.findIndex(isMerge)),
      );
    }),
  );
bigScenario(
  "Size Send: S1 join a preview without waiting for features or starting another check",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.includeListVersions();
      world.changeVariable();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      onshape.interfere({
        on: isListRead,
        after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* world.built();
      yield* Effect.forkScoped(previewed(world));
      yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
      // OnshapeExplorer holds a single permit for the whole apply call.
      // A read on that route blocks the next write even after server handoff.
      const list = onshape.calls.find(isListRead);
      assert.strictEqual(list?.route, "read");
      assert.include(list!.path, "/m/" + onshape.branches()[0]!.microversion + "/");
      yield* world.built(true);
      yield* world.sendAll;
      const result = yield* world.rested.pipe(Effect.timeoutOption("2 seconds"));
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(
        Option.getOrNull(result)?.state._tag,
        "merged",
        JSON.stringify(onshape.events),
      );
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(
        onshape.calls.slice(0, onshape.calls.findIndex(isMerge)).filter(isListRead),
        1,
      );
    }),
);
tableScenario("Size Send: S7 an already rejected preview cannot bypass the check", (world) =>
  Effect.gen(function* () {
    world.includeListVersions();
    world.changeVariable();
    world.onshape.forceState("Boss", "ERROR");
    yield* world.built();
    yield* previewed(world);
    yield* world.built(true);
    yield* world.sendAll;
    yield* world.rested;
    assert.isFalse(world.onshape.calls.some(isMerge));
  }),
);
for (const same of [true, false])
  tableScenario(
    `Size Send: S4 S5 S6 resume and take back after another edit, same row ${same}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.includeListVersions();
        world.changeVariable();
        yield* world.built(true);
        const checking = yield* Deferred.make<void>();
        onshape.interfere({
          on: isMerge,
          after: Effect.sync(() => onshape.forceState("Boss", "ERROR")),
        });
        onshape.interfere({
          on: (call) => onshape.calls.some(isMerge) && isListRead(call),
          before: Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* world.sendAll;
        const sent = yield* world.rested;
        assert.strictEqual(sent.state._tag, "merged", describeState(sent.state));
        yield* Deferred.await(checking).pipe(Effect.timeout("3 seconds"));
        world.onRestart(Stream.make(owner));
        yield* world.restart;
        const issue = yield* world.sizeProblem;
        assert.strictEqual(issue.batchId, sent.batchId);
        assert.deepEqual(issue.features, ["Boss"]);
        assert.lengthOf(onshape.calls.filter(isMerge), 1);
        onshape.editTable(onshape.mainId, SIZES, (rows) =>
          rows.map((row) =>
            row.name === (same ? "width" : "height") ? { ...row, expression: "33 mm" } : row,
          ),
        );
        onshape.forceState("Boss", "OK");
        const before = onshape.calls.length;
        const result = yield* Effect.exit(world.takeBackSizes(issue.batchId));
        if (same) {
          if (Exit.isSuccess(result)) yield* world.rested;
          assert.lengthOf(onshape.calls.filter(isMerge), 1);
          assert.strictEqual(sizesIn(world)?.[0], "width 33 mm");
        } else {
          assert.isTrue(Exit.isSuccess(result), JSON.stringify(result));
          assert.strictEqual((yield* world.rested).state._tag, "merged");
          const inverse = onshape.calls.slice(before);
          assert.isTrue(inverse.slice(0, inverse.findIndex(isMerge)).some(isListRead));
          assert.deepEqual(sizesIn(world)?.slice(0, 2), ["width 40 mm", "height 33 mm"]);
          assert.isUndefined((yield* world.read)?.brokenSizes);
        }
      }),
  );

tableScenario(
  "Size Send: S5 a pending check cannot hold up a second Send or lose the first failure",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.includeListVersions();
      world.changeVariable();
      yield* world.built(false, {
        level: "probable",
        modelId: "built",
        made: [{ partId: "one", name: "Plate", syncedPartId: "original" }],
        doubtful: [],
        features: [],
        leftOut: [],
      });
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      onshape.interfere({
        on: isMerge,
        after: Effect.sync(() => onshape.forceState("Boss", "ERROR")),
      });
      onshape.interfere({
        on: (call) => onshape.calls.some(isMerge) && isListRead(call),
        after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      });
      yield* world.sendAll;
      const first = yield* world.rested;
      assert.strictEqual(first.state._tag, "merged");
      yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
      yield* world.refreshed;
      onshape.forceState("Boss", "OK");
      world.changeVariable("height", "30 mm");
      yield* world.built(true);
      yield* world.sendAll;
      assert.strictEqual((yield* world.rested).state._tag, "merged");
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* world.sizeProblem).batchId, first.batchId);
      assert.lengthOf(onshape.calls.filter(isMerge), 2);
    }),
);
tableScenario("Size Send: S4 stop during readback still prevents merge", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.changeVariable();
    yield* world.built(true);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.interfere({
      on: (call) => onshape.calls.some(isTableWrite) && isTableRead(call),
      before: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    yield* world.sendAll;
    yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
    yield* world.stopSend;
    yield* Deferred.succeed(release, undefined);
    yield* world.rested;
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);
for (const obstacle of [
  "lost read",
  "unknown elsewhere",
  "interrupted inverse",
  "discarded inverse",
  "later fix",
] as const)
  tableScenario(`Size Send: S10 S11 S12 keep a named failure through ${obstacle}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      if (obstacle === "unknown elsewhere")
        onshape.addStudio({ ...breaksSide, status: () => "UNKNOWN" });
      world.changeVariable();
      yield* world.built(true);
      onshape.interfere({
        on: isMerge,
        after: Effect.sync(() => onshape.forceState("Boss", "ERROR")),
      });
      if (obstacle === "lost read") onshape.interfere({ on: isListRead, lose: "request" });
      yield* world.sendAll;
      yield* world.refreshed;
      const issue = yield* world.sizeProblem;
      assert.deepEqual(issue.features, ["Boss"]);
      onshape.forceState("Boss", "OK");
      if (obstacle === "interrupted inverse") {
        onshape.interfere({ on: isTableWrite, lose: "request" });
        yield* world.takeBackSizes(issue.batchId);
        const failed = yield* world.rested;
        assert.strictEqual(failed.state._tag, "interrupted");
        yield* world.continueSend(failed.batchId);
        assert.strictEqual((yield* world.rested).state._tag, "merged");
        assert.strictEqual(sizesIn(world)?.[0], "width 40 mm");
      } else if (obstacle === "discarded inverse") {
        onshape.editTable(onshape.mainId, SIZES, (rows) =>
          rows.map((row) => (row.name === "width" ? { ...row, expression: "33 mm" } : row)),
        );
        yield* world.takeBackSizes(issue.batchId);
        assert.strictEqual((yield* world.rested).state._tag, "conflicted");
        yield* world.discard;
        assert.deepEqual((yield* world.read)?.brokenSizes, issue);
        assert.lengthOf(onshape.calls.filter(isMerge), 1);
      } else if (obstacle === "later fix") {
        world.changeVariable("width", "45 mm");
        yield* world.built(true);
        const before = onshape.calls.length;
        yield* world.sendAll;
        yield* world.refreshed;
        const calls = onshape.calls.slice(before);
        assert.isTrue(calls.slice(0, calls.findIndex(isMerge)).some(isListRead));
        assert.isUndefined((yield* world.read)?.brokenSizes);
      }
    }),
  );
for (const order of ["deleted", "repair first", "sibling last", "restart"] as const)
  tableScenario(
    `Size Send: S13 reconcile a checked repair with the original verdict, ${order}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const sibling = order === "sibling last" || order === "restart";
        if (sibling) onshape.addStudio(breaksSide);
        world.includeListVersions();
        world.changeVariable();
        yield* world.built(true);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onshape.interfere({
          on: isMerge,
          after: Effect.sync(() => onshape.forceState("Boss", "ERROR")),
        });
        if (order !== "deleted")
          onshape.interfere({
            on: sibling ? isListOf(SIDE) : isListRead,
            after: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          });
        yield* world.sendAll;
        yield* world.refreshed;
        const sent = (yield* world.read)!;
        if (order !== "deleted") yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
        if (order !== "repair first")
          assert.deepEqual((yield* world.sizeProblem).features, ["Boss"]);
        onshape.forceState("Boss", "OK");
        world.change(order === "deleted" ? remove("Boss") : setValue("Boss", "depth", "9 mm"));
        yield* world.sendAll;
        const repair = yield* world.rested;
        assert.strictEqual(repair.state._tag, "merged", describeState(repair.state));
        yield* world.refreshed;
        if (order === "restart") {
          world.onRestart(Stream.make(owner));
          yield* world.restart;
        }
        yield* Deferred.succeed(release, undefined);
        if (sibling) {
          assert.deepEqual((yield* world.sizeProblem).features, [
            "Side plate / Side plate extrude",
          ]);
        } else {
          const receipt = NodePath.resolve(
            world.file,
            "../../cad-size-checks",
            encodeURIComponent(sent.batchId) + ".json",
          );
          yield* Effect.sleep("10 millis").pipe(
            Effect.repeat({ while: () => NodeFS.existsSync(receipt), times: 100 }),
          );
          assert.isUndefined((yield* world.read)?.brokenSizes);
          assert.isFalse(NodeFS.existsSync(receipt));
        }
        assert.lengthOf(onshape.calls.filter(isMerge), 2);
      }),
  );
for (const newer of [false, true])
  tableScenario(
    `Size Send: S14 S15 verified shared tabs belong to their Send, newer Send ${newer}`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        onshape.addStudio({ tab: SIDE, name: "Side plate", uses: [SIZES] });
        onshape.addStudio({ tab: "8".repeat(24), name: "Unrelated", uses: [] });
        onshape.addAssembly({ name: "Gearbox", copies: [] });
        // The desktop fixture returns the document version in the path,
        // but only the selected studio has its own per-tab version.
        if (!newer)
          for (let i = 0; i < 3; i++)
            onshape.interfere({
              on: isTabsRead,
              answer: {
                status: 200,
                body: [
                  { id: SIDE, name: "Side plate", elementType: "PARTSTUDIO" },
                  { id: "8".repeat(24), name: "Unrelated", elementType: "PARTSTUDIO" },
                  { id: "7".repeat(24), name: "Gearbox", elementType: "ASSEMBLY" },
                ],
              },
            });
        world.sharedWith("Side plate");
        world.changeVariable();
        yield* world.built(true);
        const release = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        onshape.interfere({
          on: isListOf(SIDE),
          after: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
        });
        yield* world.sendAll;
        const sent = yield* world.rested;
        assert.strictEqual(sent.state._tag, "merged");
        yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"));
        yield* world.refreshed;
        assert.isUndefined((yield* world.read)?.agreed?.alsoChanges);
        if (newer) {
          world.change(setValue("Boss", "depth", "9 mm"));
          yield* world.sendAll;
          assert.strictEqual((yield* world.rested).state._tag, "merged");
          yield* world.refreshed;
        }
        yield* Deferred.succeed(release, undefined);
        const receipt = NodePath.resolve(
          world.file,
          "../../cad-size-checks",
          encodeURIComponent(sent.batchId) + ".json",
        );
        yield* Effect.sleep("10 millis").pipe(
          Effect.repeat({ while: () => NodeFS.existsSync(receipt), times: 200 }),
        );
        assert.isFalse(NodeFS.existsSync(receipt));
        const expected = newer
          ? undefined
          : { partStudios: ["Side plate"], notChecked: [], assemblies: ["Gearbox"] };
        assert.deepEqual((yield* world.read)?.agreed?.alsoChanges, expected);
        yield* world.restart;
        assert.deepEqual((yield* world.read)?.agreed?.alsoChanges, expected);
      }),
  );
const lateReads = [
  ["nothing", () => false, 0],
  ["the history", isHistoryRead, 1],
  ["the history, twice", isHistoryRead, 2],
  ["the version", isVersionRead, 2],
  ["the features", isListRead, 1],
  ["the table", isTableRead, 1],
  ["everything", () => true, 2],
] as const;
for (const [what, on, times] of lateReads)
  bigScenario(`G1 G2 G5 G8 one click merges a value in a large part, late: ${what}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const before = derivedFrom(onshape.main().studio.features);
      onshape.answerLate(on, times);
      world.changeVariable();
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      assert.isTrue("unchecked" in state && !state.unchecked, describeState(state));
      yield* world.refreshed;
      assert.lengthOf(onshape.branches(), 0);
      assert.deepEqual(sizesIn(world), newSizes);
      assert.notStrictEqual(derivedFrom(onshape.main().studio.features), before);
      assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
    }),
  );

for (const on of [isHistoryRead, isVersionRead, isListRead] as const)
  bigScenario(`G1 values and features, one after the other, late: ${on.name}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.editTable(onshape.mainId, OUTER, () => sizes.slice(0, 1));
      world.sync();
      onshape.answerLate(on, 1);
      world.changeVariable();
      world.changeVariable("width", "60 mm", OUTER);
      world.change(setValue("Fillet", "radius", "4 mm"));
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      assert.lengthOf(onshape.calls.filter(isTableWrite), 2);
      assert.lengthOf(onshape.calls.filter(isCreateBranch), 1);
    }),
  );

placing("G1 names and placed parts whose entries come late are merged", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.answerLate(isHistoryRead, 2);
    world.change(addBrace);
    world.look(named);
    yield* world.place(placedAt("Tower brace", ofDraft, 0.4));
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", describeState(state));
    assert.lengthOf(world.robotInMain(), untouched.length + 1);
  }),
);

for (const [what, is] of [
  ["history", isHistoryRead],
  ["version", isVersionRead],
  ["features", isListRead],
] as const)
  bigScenario(
    `G3 a write that never shows in the ${what} is not called an edit, and goes out once`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const on = onBranch(world, is);
        onshape.answerLate(on, Number.POSITIVE_INFINITY);
        // The first look can still be from before any write.
        const isLate = (call: OnshapeCall) => on(call) && onshape.calls.some(isTableWrite);
        runOutOfTime(world, isLate);
        world.changeVariable();
        yield* world.sendAll;
        const first = yield* world.rested;
        assert.strictEqual(failureOf(first)?.reason, "not-confirmed", describeState(first.state));
        assert.isFalse(onshape.calls.some(isMerge));
        onshape.answerLate(() => false, 0);
        yield* world.sendAll;
        const { state } = yield* world.rested;
        assert.strictEqual(state._tag, "merged", describeState(state));
        const written = onshape.calls.filter(isTableWrite).map(({ path }) => path);
        assert.lengthOf(written, 2);
        assert.lengthOf(new Set(written), 2, "both went to the same branch");
      }),
  );

/** Somebody works on the only branch. */
const theyWork = ({ onshape }: World, act: (branch: OnshapeWorkspaceId) => void) =>
  Effect.sync(() => act(onshape.branches()[0]!.id));
const theirRow = { name: "gap", type: "LENGTH", expression: "2 mm", description: "Theirs" };
const theirWork = {
  "in this tab":
    ({ onshape }: World) =>
    (branch: OnshapeWorkspaceId) =>
      onshape.edit(branch, "a thicker boss", setValue("Boss", "depth", "9 mm")),
  "in the same table":
    ({ onshape }: World) =>
    (branch: OnshapeWorkspaceId) =>
      onshape.editTable(branch, SIZES, (rows) => [...rows, theirRow]),
  "in another tab": ({ onshape }: World) => onshape.editElsewhere,
} as const;
for (const [where, work] of Object.entries(theirWork))
  for (const when of ["before", "after"] as const)
    for (const [late, on] of [
      ["at once", () => false],
      ["late", isHistoryRead],
      ["with everything late", () => true],
    ] as const)
      bigScenario(`G4 somebody writes ${where} right ${when} the send, shown ${late}`, (world) =>
        Effect.gen(function* () {
          const { onshape } = world;
          onshape.answerLate(on, 1);
          onshape.interfere({ on: isTableWrite, [when]: theyWork(world, work(world)) });
          world.changeVariable();
          yield* world.sendAll;
          const batch = yield* world.rested;
          assert.strictEqual(
            failureOf(batch)?.reason,
            "branch-changed",
            describeState(batch.state),
          );
          assert.isFalse(onshape.calls.some(isMerge));
        }),
      );

for (const hasHistory of [true, false])
  tableScenario(
    `G6 an edit of a feature that was not sent stops it ${hasHistory ? "with" : "without"} the history`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        world.changeVariable();
        if (!hasHistory) {
          const isLast = (call: OnshapeCall) =>
            isHistoryRead(call) && onshape.calls.some(onBranch(world, isListRead));
          const answer = { status: 200, body: onshape.main().history };
          onshape.interfere({ on: isLast, answer });
          const before = Effect.sync(() => world.passTime(21_000));
          onshape.interfere({ on: isLast, before, answer });
        }
        onshape.interfere({
          on: onBranch(world, isListRead),
          before: theyWork(world, theirWork["in this tab"](world)),
        });
        yield* world.sendAll;
        const batch = yield* world.rested;
        const failure = failureOf(batch);
        assert.strictEqual(failure?.reason, "branch-changed", describeState(batch.state));
        assert.strictEqual(failure?.mismatch?.featureId, "Boss");
        assert.isFalse(onshape.calls.some(isMerge));
      }),
  );

bigScenario("G7 a derived part that comes out differently is for the user to decide", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    world.changeVariable();
    world.comparing.check = differsAt("Derived");
    yield* world.sendAll;
    const { state } = yield* waits(world, "ready-to-merge", "shape-differs");
    assert.deepEqual(state._tag === "ready-to-merge" && state.shape, differsAt("Derived"));
    assert.lengthOf(world.comparing.asked, 1);
    assert.notStrictEqual(
      derivedFrom(onshape.branches()[0]!.studio.features),
      derivedFrom(onshape.main().studio.features),
    );
  }),
);

tableScenario("G2 another Part Studio that breaks is found when its answer comes late", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.addStudio(breaksSide);
    onshape.answerLate(isListOf(SIDE), 1);
    world.changeVariable();
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag === "failed" && state.failure._tag, "other-part-studio");
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

bigScenario("G9 a user who stops it while Weaver waits for Onshape is heard", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const waiting = yield* Deferred.make<void>();
    const goOn = yield* Deferred.make<void>();
    onshape.answerLate(isHistoryRead, 2);
    let looks = 0;
    onshape.interfere({
      on: (call) => isHistoryRead(call) && ++looks === 2,
      before: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(goOn))),
    });
    world.changeVariable();
    yield* world.sendAll;
    yield* Deferred.await(waiting);
    yield* world.stopSend;
    yield* Deferred.succeed(goOn, undefined);
    yield* waits(world, "ready-to-merge");
  }),
);

bigScenario(
  "G5 a derived part is not named as overwritten when somebody else saves a value",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      onshape.interfere({
        on: isMerge,
        before: Effect.sync(() => onshape.editTable(onshape.mainId, OUTER, () => [theirRow])),
      });
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.isTrue(state._tag.startsWith("merged"), describeState(state));
      assert.notInclude(overwrittenOf(state) ?? [], "Derived 1");
    }),
);

bigScenario(
  "G5 work in the tab of a derived part stops it when the history is cut short",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      world.changeVariable();
      world.change(setValue("Fillet", "radius", "4 mm"));
      onshape.interfere({
        on: isUpdate,
        // It has a new version then, and only the feature that names it says so.
        before: theyWork(world, (branch) =>
          onshape.edit(branch, "the part it comes from", (features) =>
            features.map((one) =>
              one.featureId === "Derived"
                ? withParameter(one, "partStudio", {
                    namespace: `e${"9".repeat(24)}::m${"2".repeat(24)}`,
                  })
                : one,
            ),
          ),
        ),
      });
      onshape.interfere({
        on: (call) => isHistoryRead(call) && onshape.calls.some(isUpdate),
        answer: () => ({ status: 200, body: onshape.branches()[0]!.history.slice(0, 1) }),
      });
      yield* world.sendAll;
      const batch = yield* world.rested;
      const failure = failureOf(batch);
      assert.strictEqual(failure?.reason, "branch-changed", describeState(batch.state));
      assert.strictEqual(failure?.mismatch?.featureId, "Derived");
    }),
);

bigScenario("G3 a value goes out once when the second look at the history fails", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.answerLate(isHistoryRead, 1);
    let looks = 0;
    onshape.interfere({
      on: (call) => isHistoryRead(call) && ++looks === 2,
      fail: new OnshapeUnavailableError({ maybeSent: false }),
    });
    world.changeVariable();
    yield* world.sendAll;
    const first = yield* world.rested;
    assert.strictEqual(
      first.state._tag === "failed" && first.state.failure._tag,
      "onshape",
      describeState(first.state),
    );
    // Onshape still says that nothing has been written there.
    const old = onshape.branches()[0]!;
    onshape.interfere({
      on: (call) => isVersionRead(call) && call.path.includes(old.id),
      answer: { status: 200, body: { microversion: onshape.main().microversion } },
    });
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", describeState(state));
    const written = onshape.calls.filter(isTableWrite).map(({ path }) => path);
    assert.lengthOf(written, 2);
    assert.lengthOf(new Set(written), 2, "both went to the same branch");
  }),
);

tableScenario("G2 one of two tables that comes late alone is asked for again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.editTable(onshape.mainId, OUTER, () => sizes.slice(0, 1));
    world.sync();
    world.changeVariable();
    world.changeVariable("width", "60 mm", OUTER);
    const variables = sizes.slice(0, 1).map((row) => ({ ...row, value: "worked out" }));
    onshape.interfere({
      on: (call) =>
        isTableRead(call) &&
        call.path.includes(`/e/${OUTER}/`) &&
        onshape.calls.filter(isTableWrite).length === 2,
      answer: { status: 200, body: [{ variableStudioReference: null, variables }] },
    });
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", describeState(state));
  }),
);

bigScenario("G4 their entry is not taken for ours while ours is late", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.interfere({
      on: isTableWrite,
      before: theyWork(world, theirWork["in this tab"](world)),
    });
    // Everything but the table shows their edit and nothing of ours, up to the merge.
    const isLate = onBranch(world, (call) => !isTableRead(call));
    onshape.answerLate(isLate, Number.POSITIVE_INFINITY);
    runOutOfTime(world, (call) => isHistoryRead(call) && onshape.calls.some(isTableWrite));
    world.changeVariable();
    yield* world.sendAll;
    const batch = yield* world.rested;
    assert.strictEqual(failureOf(batch)?.reason, "branch-changed", describeState(batch.state));
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

for (const lose of ["request", "answer"] as const)
  bigScenario(`G3 a value whose ${lose} is lost goes to no branch twice`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.interfere({ on: isTableWrite, lose });
      world.changeVariable();
      yield* world.sendAll;
      assert.strictEqual((yield* world.rested).state._tag, "interrupted");
      const old = onshape.branches()[0]!;
      onshape.interfere({
        on: (call) => isVersionRead(call) && call.path.includes(old.id),
        answer: { status: 200, body: { microversion: onshape.main().microversion } },
      });
      yield* world.sendAll;
      const { state } = yield* world.rested;
      assert.strictEqual(state._tag, "merged", describeState(state));
      const written = onshape.calls.filter(isTableWrite).map(({ path }) => path);
      assert.lengthOf(new Set(written), written.length, "both went to the same branch");
    }),
  );

bigScenario("G5 a look at the history that fails is no edit by somebody", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.interfere({
      on: (call) => isHistoryRead(call) && onshape.calls.some(onBranch(world, isListRead)),
      fail: new OnshapeUnavailableError({ maybeSent: false }),
    });
    world.changeVariable();
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag === "failed" && state.failure._tag, "onshape");
    yield* world.sendAll;
    assert.strictEqual((yield* world.rested).state._tag, "merged");
    assert.lengthOf(onshape.calls.filter(isTableWrite), 1);
  }),
);

scenario("G4 work in another tab keeps the bar where it is after a cut off", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.interfere({ on: isAdd, before: theyWork(world, onshape.editElsewhere) });
    yield* refuseLastMove(world);
    const moved = onshape.calls.filter(isBarMove).length;
    yield* world.apply;
    const { state } = yield* world.settled;
    assert.strictEqual(stopReason(state), "branch-changed", describeState(state));
    assert.lengthOf(onshape.calls.filter(isBarMove), moved);
  }),
);

bigScenario("G5 a table that was renamed since the last sync is sent, and at once", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.renameTable(SIZES, "Measures");
    world.changeVariable();
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.strictEqual(state._tag, "merged", describeState(state));
    assert.lengthOf(onshape.calls.filter(isHistoryRead), 2);
  }),
);

bigScenario("G5 a history that cannot be read is no edit by somebody", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.interfere({
      on: (call) => isHistoryRead(call) && onshape.calls.some(onBranch(world, isListRead)),
      answer: { status: 500, body: { message: "Try later." } },
    });
    world.changeVariable();
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.notStrictEqual(stopReason(state), "branch-changed", describeState(state));
    assert.isFalse(onshape.calls.some(isMerge));
  }),
);

bigScenario("G4 a table that they wrote to right before goes into main as it was sent", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const work = theyWork(world, theirWork["in the same table"](world));
    onshape.interfere({ on: isTableWrite, before: work });
    // Everything but the table shows their write and never ours, which has replaced it.
    const isLate = onBranch(world, (call) => !isTableRead(call));
    onshape.answerLate(isLate, Number.POSITIVE_INFINITY);
    world.changeVariable();
    yield* world.sendAll;
    const { state } = yield* world.rested;
    assert.deepEqual(sizesIn(world), newSizes);
    const withoutTheirs = onshape
      .main()
      .studio.features.filter(({ featureId }) => featureId !== "Derived");
    assert.isTrue(sameFeatureJson(withoutTheirs, bigPart.slice(1)));
    // It says that this was not what it had checked.
    assert.isTrue("unchecked" in state && state.unchecked, describeState(state));
  }),
);
