// oxlint-disable-next-line effecttsgo/node-builtin-import -- the hash that the model worker makes too
import * as NodeCrypto from "node:crypto";

import {
  type CadAssembly,
  type CadAssemblyModelFile,
  type CadBatchInput,
  CadBatchId,
  type CadColor,
  type CadLocalError,
  CadMilestoneId,
  type CadPartLook,
  type CadModelFile,
  type CadModelSource,
  type CadOnshapeModelFile,
  CadModelBase,
  CadPartStudioRef,
  OnshapeUserId,
  type CadReadModelInput,
  CadRequestError,
  type CadThreadInput,
  type OnshapeFeatureId,
  NonNegativeInt,
  OnshapeMicroversionId,
  ThreadId,
} from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import { issueCadModelUrl } from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { RobotAnswer, type RobotRequest } from "../assembly/writeRobotFile.ts";
import { withPartDetails, withPartLooks } from "./partLooks.ts";
import { cadModelPath } from "./modelPath.ts";
import type { ModelDetails } from "./writeModelFile.ts";

/** Past this, models no thread uses go at once, and then spare ones. Models in use always stay. */
const SIZE_LIMIT_BYTES = 2 * 1024 ** 3;
/** A client may still be downloading the model that a sync just replaced. */
const UNUSED_KEEP_MS = 24 * 60 * 60_000;
/** Nor does a file go, however full the disk is, this soon after somebody was told where to download it. */
const DOWNLOAD_MS = 10 * 60_000;

/** Folders of builds in progress. */
const BUILD_PREFIX = "build-";
/** Far longer than any recorded part needs, so one stuck build cannot hold up the next forever. */
const BUILD_TIMEOUT = "5 minutes";

/** What this computer rebuilt, and Onshape has not seen. */
type LocalSource = Extract<CadModelSource, { readonly _tag: "local" | "milestone" }>;

/** Onshape's answers about one Part Studio at one version, unparsed. */
interface OnshapeShape {
  /** Binary glTF with a node per face and face appearances. */
  readonly facesGlb: Uint8Array;
  /** The tessellated edges, as JSON, at the same level of detail. Null when Onshape did not give them. */
  readonly edgesJson: Uint8Array | null;
  /** By part id, used where the glTF is white, as it is for parts on Onshape's automatic color. */
  readonly partColors: ReadonlyMap<string, CadColor>;
  /** By part id, whether it is a solid and not a surface. Unknown parts are left out. */
  readonly solidParts: ReadonlyMap<string, boolean>;
}

const DrawingSource = Schema.Struct({
  before: CadModelBase,
  accountId: OnshapeUserId,
  source: CadPartStudioRef,
  prefixLength: NonNegativeInt,
});
type DrawingSource = typeof DrawingSource.Type;

/** Ready-to-draw model files, one per distinct model, shared by the threads that show it. */
export class CadModels extends Context.Service<
  CadModels,
  {
    /** Moves the checked shape into the Send slot, so a later preview cannot replace it. */
    readonly keepPreview: (
      input: CadBatchInput & { readonly modelId: string },
    ) => Effect.Effect<boolean>;
    /** Candidates only. The mirror checks the account and full source of the saved list. */
    readonly syncedCopies: (
      base: CadModelBase,
    ) => Effect.Effect<ReadonlyArray<{ syncedThreadId: ThreadId; modelId: string }>>;
    /** Under the copy lock, reuse a checked Send or a synced file of the same part. */
    readonly adoptSynced: (
      input: CadThreadInput & {
        readonly base: CadModelBase;
        readonly retain?: DrawingSource;
        readonly from:
          | { readonly batchId: CadBatchId; readonly modelId: string }
          | { readonly before: CadModelBase }
          | { readonly syncedThreadId: ThreadId; readonly modelId: string };
      },
    ) => Effect.Effect<boolean>;
    /** Add ownership to the synced mesh only while it still represents this tab and version. */
    readonly noteFaceMakers: (
      input: CadThreadInput & {
        readonly base: CadModelBase;
        /** Null preserves the face owners of an older mesh while adding body answers. */
        readonly faceFeatureIds: ReadonlyMap<string, ReadonlyArray<OnshapeFeatureId>> | null;
        readonly bodyQueries?: ModelDetails["bodyQueries"];
      },
    ) => Effect.Effect<boolean>;
    readonly read: (input: CadReadModelInput) => Effect.Effect<CadModelFile, CadLocalError>;
    /**
     * Builds a model from Onshape's answers, unparsed and both at the same level of detail. A thread
     * keeps its synced, preview and sent models side by side; each save replaces only its own kind,
     * and a failed one replaces nothing. Null when there are no parts: then the thread has no model
     * of that kind.
     */
    readonly save: (
      input: OnshapeShape & {
        readonly threadId: ThreadId;
        readonly source: CadOnshapeModelFile["source"];
        readonly preview?: true;
        /** Compare a sibling without changing the selected tab's picture. */
        readonly comparisonOnly?: true;
        readonly microversionId: OnshapeMicroversionId;
        /** By face id, the features that made the face, earliest first. Unknown faces are left out. */
        readonly faceFeatureIds: ReadonlyMap<string, ReadonlyArray<OnshapeFeatureId>>;
        readonly bodyQueries?: ModelDetails["bodyQueries"];
        /** For a synced model of the part that was open already: the shapes of milestones stay to look at. */
        readonly isSamePart?: boolean;
      },
    ) => Effect.Effect<CadModelFile | null, CadLocalError>;
    /**
     * Gives parts of the batch's model the names and colors that they have in Onshape by now, by their ids.
     * Says which model that is then, null without one.
     */
    readonly lookBatch: (
      input: CadBatchInput & {
        readonly looks: ReadonlyMap<string, Pick<CadPartLook, "name" | "color">>;
      },
    ) => Effect.Effect<string | null, CadLocalError>;
    /**
     * For a copy that Onshape has no model of: of `base`, or of a part that was started here.
     * `partsWithoutShape` is how many parts it lists all the same, null when that is not known. The
     * shapes of milestones stay to look at when it is the part that was open already.
     */
    readonly dropSynced: (
      input: CadThreadInput & {
        readonly base: CadModelBase | null;
        readonly retain?: DrawingSource;
        readonly partsWithoutShape: number | null;
        readonly isSamePart: boolean;
      },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * Takes over the file at `modelPath`, whose hash is the source's `modelId`, as the thread's model
     * of the draft or of a milestone. Says false, and keeps nothing, when `comparedWith` is no longer
     * Onshape's shape of `base` in `shapesOf`. For the same reason both go when a synced one is saved or dropped,
     * and then a milestone's stays only for `keptMilestone`.
     */
    readonly saveLocal: (input: {
      readonly threadId: ThreadId;
      readonly source: LocalSource;
      readonly modelPath: string;
      readonly base: CadModelBase | null;
      readonly comparedWith: string | null;
      /** Display only. Never put a retained drawing in the compared draft slot. */
      readonly picture?: { modelId: string | null };
      /**
       * What to say of the shape when it is needed again, and a name for all that it was made of. One of a
       * milestone then stays for `keptMilestone` beside those of others, up to a limit. One of the draft
       * does so only once `noteDraftShape` has asked for it.
       */
      readonly keep?: { readonly madeOf: string; readonly result: unknown };
    }) => Effect.Effect<boolean, CadLocalError>;
    /**
     * The shape of a milestone made of just this, if it is still here, as the thread's model of a
     * milestone from now on. With null, whatever it was made of, for one from before the last sync, which
     * nothing can build again. `result` is as it was given, maybe by another version of Weaver.
     */
    readonly keptMilestone: (
      threadId: ThreadId,
      milestoneId: CadMilestoneId,
      madeOf: string | null,
    ) => Effect.Effect<
      { readonly modelId: string; readonly result: unknown } | null,
      CadLocalError
    >;
    /**
     * Keeps the shape that the draft has now for a state that is saved of it, to look at after a sync. It is
     * this computer's one of just `draftRevision`, or Onshape's of `unchanged`, with what to say of it. Does
     * nothing when neither is here, and never fails.
     */
    readonly noteDraftShape: (input: {
      readonly threadId: ThreadId;
      readonly milestoneId: CadMilestoneId;
      readonly draftRevision: number;
      readonly unchanged: {
        readonly base: CadModelBase;
        readonly describe: (modelId: string) => unknown;
      } | null;
    }) => Effect.Effect<void>;
    /** The milestones whose shapes are here without a rebuild. */
    readonly keptMilestones: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlySet<CadMilestoneId>, CadLocalError>;
    /** The threads for which `keptMilestones` has another answer now. */
    readonly keptChanges: Stream.Stream<ThreadId>;
    /** The draft's shape, or that of this milestone, which is looked at from now on without one. */
    readonly dropLocal: (
      threadId: ThreadId,
      of:
        | { readonly _tag: "local" }
        | { readonly _tag: "milestone"; readonly milestoneId: CadMilestoneId },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * The file of Onshape's own shape of `base`, null when Onshape has nothing to draw, and the
     * draft and the milestone that this computer's models are of, null when there is none.
     */
    readonly shapesOf: (
      threadId: ThreadId,
      base: CadModelBase | null,
    ) => Effect.Effect<
      {
        readonly onshapePath: string | null;
        readonly synced: SyncedMatch;
        /** The copy was saved for this base before its shape or even a part count. */
        readonly referencePending?: true;
        /** When the shape of `base` was stored, null when that is not noted or it is not here. */
        readonly storedAt: string | null;
        readonly shapeModelId?: string;
        readonly beforeSend?: DrawingSource & { readonly path: string };
        /** How many parts of `base` Onshape lists and has no shape for. */
        readonly partsWithoutShape: number;
        readonly localRevision: number | null;
        readonly milestoneId: CadMilestoneId | null;
      },
      CadLocalError
    >;
    /** Call when a batch is merged or discarded, and before it rebuilds on a new branch. Does nothing without a model. */
    readonly dropBatch: (input: CadBatchInput) => Effect.Effect<void, CadLocalError>;
  }
>()("t3/cad/models/CadModels") {}

/**
 * The shapes that the pieces of an assembly are drawn from, and the assembly put together from them. All
 * threads share a shape. A thread's own are in use from the moment it asks for them until it drops its
 * assembly or saves one without them, so no cleanup takes one while the others still arrive. A save that
 * was overtaken by a newer one, or by a drop, changes nothing and fails with `no-model`.
 */
export class CadShapes extends Context.Service<
  CadShapes,
  {
    /** A preload has no thread to pin its file. Gives null when there is nothing to draw. */
    readonly saveShape: (
      input: OnshapeShape & { readonly threadId: ThreadId | null },
    ) => Effect.Effect<string | null, CadLocalError>;
    /** Whether a shape from before is still here. Then the thread uses it from now on. */
    readonly keepShape: (input: {
      readonly threadId: ThreadId;
      readonly modelId: string;
    }) => Effect.Effect<boolean, CadLocalError>;
    /**
     * The same for a shape that the thread needs whichever assembly it has, and as long as there is a thread:
     * no save and no drop lets go of it.
     */
    readonly pinShape: (input: {
      readonly threadId: ThreadId;
      readonly modelId: string;
    }) => Effect.Effect<boolean, CadLocalError>;
    /**
     * Puts the pieces together from the shapes there are, null for one that is not here yet, and makes that
     * the thread's assembly. `modelId` is null when there is nothing to draw. `missing` are the ids of
     * pieces whose part is not in its shape. For the `movable` ones, by id, `own` is how they lie in it.
     */
    readonly saveAssembly: (input: {
      readonly threadId: ThreadId;
      readonly pieces: CadAssembly["pieces"];
      readonly shapes: ReadonlyArray<string | null>;
      readonly movable: ReadonlyArray<string>;
      /** No shape is still to come. Until then, all that the thread has asked for stays in use. */
      readonly isWhole: boolean;
      /** With nothing to draw, the last one stays, and nothing is saved. */
      readonly isUnconfirmed?: boolean;
      /** With a draft tab substituted. Never replaces the assembly of the last sync. */
      readonly draftOf?: {
        readonly modelId: string;
        readonly missing: ReadonlyArray<string>;
        /** Serialize just publication with Send, after the worker has finished. */
        readonly whileCurrent: <E>(save: Effect.Effect<void, E>) => Effect.Effect<boolean, E>;
      };
      /** A display-only size edit. The last shape comes from the worker's temporary file.
       * No saved draft or assembly record is changed. */
      readonly picture?: { readonly path: string; readonly visible: { modelId: string | null } };
      /** Runs in the same step as the change, which nothing can cut in two. */
      readonly whenSaved: (answer: RobotAnswer) => Effect.Effect<void>;
    }) => Effect.Effect<RobotAnswer, CadLocalError>;
    /** Keep one draft file through later edits. Restore only on the same base. */
    readonly holdDraft: (
      threadId: ThreadId,
      baseModelId: string,
      modelId: string,
    ) => {
      readonly release: () => void;
      readonly restore: Effect.Effect<boolean, CadLocalError>;
    };
    /** The last one put together. Fails with `no-model` when there is none. */
    readonly readAssembly: (
      input: CadThreadInput & { readonly draftModelId?: string },
    ) => Effect.Effect<CadAssemblyModelFile, CadLocalError>;
    readonly dropAssembly: (input: CadThreadInput) => Effect.Effect<void, CadLocalError>;
  }
>()("t3/cad/models/CadModels/CadShapes") {}

/**
 * Whether the synced model is of the base that is asked about. With `other`, what Onshape has to draw
 * for that base is not known, also because it had no shape for parts that are there. `not-noted` is for records from before it was kept: nothing speaks
 * against them, and the next sync replaces them.
 */
export type SyncedMatch = "same" | "other" | "not-noted";

const savedModel = {
  modelId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  microversionId: OnshapeMicroversionId,
};
const ThreadModels = Schema.Struct({
  threadId: ThreadId,
  synced: Schema.NullOr(Schema.Struct(savedModel)),
  /** One pre-Send mesh, usable only for drawing the checked successor. */
  drawingBefore: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ modelId: savedModel.modelId, retained: DrawingSource })),
  ),
  /** What `synced` is of, also when that has nothing to draw. Absent in records from before it was kept. */
  syncedBase: Schema.optionalKey(Schema.NullOr(CadModelBase)),
  /** When that was. */
  syncedStoredAt: Schema.optionalKey(Schema.String),
  /** How many parts Onshape lists there and has no shape for. Null or absent when that is not known. */
  partsWithoutShape: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  batch: Schema.NullOr(
    Schema.Struct({
      ...savedModel,
      batchId: CadBatchId,
      /** At most one sibling is compared at a time. Released with the batch. */
      comparing: Schema.optionalKey(Schema.NullOr(savedModel.modelId)),
    }),
  ),
  preview: Schema.optionalKey(Schema.NullOr(Schema.Struct({ ...savedModel, batchId: CadBatchId }))),
  /** The draft as rebuilt on this computer. Absent in records from before there was one. */
  local: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        modelId: savedModel.modelId,
        draftRevision: NonNegativeInt,
        /** What was said of the shape. Absent in older records. */
        result: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  ),
  /** The milestone last rebuilt on this computer. */
  milestone: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ modelId: savedModel.modelId, milestoneId: CadMilestoneId })),
  ),
  /**
   * Shapes of milestones that need no rebuild, the one used last at the end. Beside `milestone`, which an
   * older Weaver on the same data still has to read. It must read the whole record, or no cleanup runs.
   */
  milestones: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        modelId: savedModel.modelId,
        milestoneId: CadMilestoneId,
        madeOf: Schema.String,
        byteLength: NonNegativeInt,
        result: Schema.Unknown,
      }),
    ),
  ),
  /** `modelId` is of the last one put together, and `shapes` are all it needs or will need. */
  assembly: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        modelId: Schema.NullOr(savedModel.modelId),
        shapes: Schema.Array(savedModel.modelId),
        draftModelId: Schema.optionalKey(savedModel.modelId),
      }),
    ),
  ),
  /** Of parts that the user has loaded for good. Absent when there are none. */
  pinned: Schema.optionalKey(Schema.Array(savedModel.modelId)),
});
type ThreadModels = typeof ThreadModels.Type;
/** Of the milestones' shapes that one thread keeps. */
const MAX_KEPT = 20;
const MAX_KEPT_BYTES = 100 * 1024 ** 2;
type Kept = NonNullable<ThreadModels["milestones"]>;
/** Made of nothing that anybody could ask for, so only a version from before a sync gets it. */
const NOTED = "";
/** The newest of `others` for which there is room beside this one. */
const fittingBeside = (keep: Kept[number] | null, others: Kept): Kept => {
  let bytes = keep?.byteLength ?? 0;
  let count = keep === null ? 0 : 1;
  const from = others.findLastIndex((one) => {
    bytes += one.byteLength;
    count += 1;
    return count > MAX_KEPT || bytes > MAX_KEPT_BYTES;
  });
  return others.slice(from + 1);
};
/**
 * Somebody looks at this milestone from now on. Its own shape stays however large it is, beside the newest
 * others that fit. Without `modelId` it has none to look at, and without `keep` it is gone after the next.
 * One that was noted stays also then: it is for the time after a sync, whatever this computer builds until then.
 */
const lookedAt = (
  { milestones = [], ...models }: ThreadModels,
  {
    modelId,
    milestoneId,
  }: { readonly modelId: string | null; readonly milestoneId: CadMilestoneId },
  keep: Kept[number] | null,
): ThreadModels => {
  const others = milestones.filter((one) => one.milestoneId !== milestoneId);
  const noted = milestones.find((one) => one.milestoneId === milestoneId && one.madeOf === NOTED);
  const stays = keep ?? noted ?? null;
  return {
    ...models,
    milestone: modelId === null ? null : { modelId, milestoneId },
    milestones: [...fittingBeside(stays, others), ...(stays === null ? [] : [stays])],
  };
};

/** Every model the thread needs. */
const modelsOf = ({
  drawingBefore,
  synced,
  batch,
  preview,
  local,
  milestone,
  milestones = [],
  assembly,
  pinned,
}: ThreadModels) => [
  ...[drawingBefore, synced, batch, preview, local, milestone, ...milestones].flatMap(
    (model) => model?.modelId ?? [],
  ),
  ...(batch?.comparing ? [batch.comparing] : []),
  ...(assembly?.modelId ? [assembly.modelId] : []),
  ...(assembly?.draftModelId ? [assembly.draftModelId] : []),
  ...(assembly?.shapes ?? []),
  ...(pinned ?? []),
];
/** All but the shapes of milestones that nobody looks at now. */
const usedBy = (models: ThreadModels) => modelsOf({ ...models, milestones: [] });
/**
 * What goes when the thread has another synced model, with which nothing that is here was compared. Of the
 * same part, the shapes of milestones stay to look at.
 */
const withoutCompared = ({ milestones = [] }: ThreadModels, isSamePart: boolean) => ({
  local: null,
  milestone: null,
  milestones: isSamePart ? fittingBeside(null, milestones) : [],
});
const isOfBase = ({ syncedBase }: ThreadModels, base: CadModelBase | null) =>
  syncedBase?.elementId === base?.elementId && syncedBase?.microversionId === base?.microversionId;
function drawingBefore(models: ThreadModels, base: CadModelBase | null, retain?: DrawingSource) {
  if (
    base &&
    retain &&
    models.synced &&
    isOfBase(models, retain.before) &&
    retain.before.microversionId === models.synced.microversionId &&
    retain.before.elementId === base.elementId &&
    retain.source.elementId === base.elementId &&
    retain.source.microversionId === base.microversionId
  )
    return { modelId: models.synced.modelId, retained: retain };
  return base && isOfBase(models, base) ? (models.drawingBefore ?? null) : null;
}
const matchOf = (models: ThreadModels, base: CadModelBase | null): SyncedMatch => {
  const { synced, syncedBase, partsWithoutShape } = models;
  if (syncedBase === undefined)
    return synced === null || synced.microversionId === base?.microversionId
      ? "not-noted"
      : "other";
  // Without a count, an older version took any refusal for an empty Part Studio.
  const isSure = synced !== null || base === null || partsWithoutShape === 0;
  return isSure && isOfBase(models, base) ? "same" : "other";
};
const ThreadModelsJson = Schema.fromJsonString(ThreadModels);
const encodeDetails = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRobotAnswer = Schema.decodeEffect(Schema.fromJsonString(RobotAnswer));
const decodeThreadModels = Schema.decodeUnknownEffect(ThreadModelsJson);
const encodeThreadModels = Schema.encodeEffect(ThreadModelsJson);

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const signer = yield* AssetSigner.AssetSigner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const node = yield* HostProcess.ExecutablePath;
  const scope = yield* Effect.scope;
  // A cleanup must not run between writing a model and recording who uses it.
  const files = yield* Semaphore.make(1);
  // One at a time: each may need hundreds of megabytes.
  const builds = yield* Semaphore.make(1);

  /** How often each batch's model was dropped, so a build that began before the last drop is not kept. */
  const drops = new Map<CadBatchId, number>();
  const dropsOf = (source: CadOnshapeModelFile["source"]) =>
    source._tag === "batch" ? (drops.get(source.batchId) ?? 0) : 0;

  /**
   * What happened to each thread's assembly, and when, so that a slow save undoes nothing that came after
   * it began. `asked` are the shapes the thread asked for since its last save began.
   */
  type AssemblyUse = {
    droppedAt: number;
    savedAt: number;
    readonly asked: Map<string, number>;
    /** Only the open viewer can publish a temporary size drawing. */
    picture?: { modelId: string | null };
  };
  const studios = new Map<
    ThreadId,
    {
      source: Extract<LocalSource, { _tag: "local" }>;
      visible: { modelId: string | null };
    }
  >();
  const assemblies = new Map<ThreadId, AssemblyUse>();
  let lastTurn = 0;
  /** The shapes of each assembly that is being put together, which no cleanup may take meanwhile. */
  const building = new Set<ReadonlyArray<string | null>>();
  const assemblyOf = (threadId: ThreadId): AssemblyUse => {
    const known = assemblies.get(threadId);
    if (known) return known;
    const fresh = { droppedAt: 0, savedAt: 0, asked: new Map<string, number>() };
    assemblies.set(threadId, fresh);
    return fresh;
  };

  const modelPath = (modelId: string) => cadModelPath(path, stateDir, modelId);
  const modelsDir = path.dirname(modelPath("any"));
  const threadsDir = path.join(modelsDir, "threads");
  const fromSource = import.meta.url.endsWith(".ts");
  const worker = yield* path.fromFileUrl(
    new URL(fromSource ? "../../cad-model-worker.ts" : "./cad-model-worker.mjs", import.meta.url),
  );

  // Hashed, because thread ids can hold characters that file names cannot.
  const threadPath = (threadId: ThreadId) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.map((hash) => path.join(threadsDir, `${hash}.json`)));
  const readThreadModels = (filePath: string) =>
    fs.readFileString(filePath).pipe(Effect.flatMap(decodeThreadModels));

  /** Cleanup counts how long a file was unused from its modification time. */
  const startUnusedAge = Effect.fnUntraced(function* (modelIds: ReadonlyArray<string>) {
    const now = (yield* Clock.currentTimeMillis) / 1000;
    for (const modelId of modelIds)
      yield* fs.utimes(modelPath(modelId), now, now).pipe(Effect.ignore);
  });

  const keptChanges = yield* PubSub.unbounded<ThreadId>();
  /** Changes which models a thread uses. The file of one it stops using stays for a while. */
  const update = Effect.fn("CadModels.update")(
    function* (threadId: ThreadId, change: (models: ThreadModels) => ThreadModels) {
      const recordPath = yield* threadPath(threadId);
      const before = (yield* fs.exists(recordPath))
        ? yield* readThreadModels(recordPath)
        : { threadId, synced: null, batch: null };
      const after = change(before);
      if (after === before) return;
      yield* writeFileStringAtomically({
        filePath: recordPath,
        contents: yield* encodeThreadModels(after),
      });
      const idsOf = ({ milestones = [] }: ThreadModels) =>
        milestones
          .map(({ milestoneId }) => milestoneId)
          .toSorted()
          .join();
      if (idsOf(before) !== idsOf(after)) yield* PubSub.publish(keptChanges, threadId);
      const [needed, used] = [new Set(modelsOf(after)), new Set(usedBy(after))];
      yield* startUnusedAge([
        ...modelsOf(before).filter((modelId) => !needed.has(modelId)),
        ...usedBy(before).filter((modelId) => needed.has(modelId) && !used.has(modelId)),
      ]);
    },
    // Its record and since when its files are unused belong together.
    Effect.uninterruptible,
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  /** When somebody was last told where to download each file. */
  const toldAt = new Map<string, number>();
  /** Where to download a model file, and how large it is. */
  const locate = Effect.fn("CadModels.locate")(function* (modelId: string) {
    toldAt.set(modelPath(modelId), yield* Clock.currentTimeMillis);
    const { size } = yield* fs.stat(modelPath(modelId));
    const relativeUrl = yield* issueCadModelUrl(modelId).pipe(
      Effect.provideService(AssetSigner.AssetSigner, signer),
    );
    return { modelId, relativeUrl, byteLength: Number(size) };
  });
  const describe = (
    model:
      | Pick<CadOnshapeModelFile, "modelId" | "microversionId" | "source">
      | { readonly modelId: string; readonly source: LocalSource },
  ) =>
    locate(model.modelId).pipe(
      Effect.map((file) => ({ ...model, ...file }) satisfies CadModelFile),
    );

  /** Runs at startup, every hour and after each change. */
  const startCleanup = Effect.gen(function* () {
    if (!(yield* fs.exists(modelsDir))) return;
    const now = yield* Clock.currentTimeMillis;
    const deletedThreads = new Set(
      (yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NOT NULL
      `).map((row) => row.threadId),
    );
    const used = new Set<string>();
    /** Shapes of milestones that nobody looks at now. Nobody needs them to go on, so they make room. */
    const spare = new Map<string, ReadonlyArray<ThreadId>>();
    const records = (yield* fs.exists(threadsDir)) ? yield* fs.readDirectory(threadsDir) : [];
    for (const name of records) {
      if (!name.endsWith(".json")) continue;
      const filePath = path.join(threadsDir, name);
      // Without knowing what every thread uses, no model is safe to delete, so a failure ends here.
      const models = yield* readThreadModels(filePath);
      if (deletedThreads.has(models.threadId)) {
        yield* fs.remove(filePath);
        yield* startUnusedAge(modelsOf(models));
      } else {
        for (const modelId of usedBy(models)) used.add(modelPath(modelId));
        for (const { modelId } of models.milestones ?? []) {
          const filePath = modelPath(modelId);
          spare.set(filePath, [...(spare.get(filePath) ?? []), models.threadId]);
        }
      }
    }

    const unused: Array<{
      filePath: string;
      bytes: number;
      since: number;
      spareFor: ReadonlyArray<ThreadId>;
    }> = [];
    let total = 0;
    for (const { name, type } of yield* fs.readDirectoryEntries(modelsDir)) {
      const filePath = path.join(modelsDir, name);
      const info = yield* fs.stat(filePath);
      const since = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      if (type === "Directory") {
        // Only by age, because a build may be running in it.
        if (name.startsWith(BUILD_PREFIX) && now - since >= UNUSED_KEEP_MS) {
          yield* fs.remove(filePath, { recursive: true });
        }
        continue;
      }
      total += Number(info.size);
      if (!used.has(filePath))
        unused.push({
          filePath,
          bytes: Number(info.size),
          since,
          spareFor: spare.get(filePath) ?? [],
        });
    }
    const isDownloading = (filePath: string) => {
      const told = toldAt.get(filePath);
      return told !== undefined && now - told < DOWNLOAD_MS;
    };
    for (const filePath of toldAt.keys()) if (!isDownloading(filePath)) toldAt.delete(filePath);
    const inOrder = unused.toSorted(
      (a, b) => Number(a.spareFor.length > 0) - Number(b.spareFor.length > 0) || a.since - b.since,
    );
    for (const { filePath, bytes, since, spareFor } of inOrder) {
      const isSpare = spareFor.length > 0;
      const isOld = !isSpare && now - since >= UNUSED_KEEP_MS;
      if (total <= SIZE_LIMIT_BYTES && !isOld) break;
      if (!isOld && isDownloading(filePath)) continue;
      // Asked right before, because a build can begin at any time.
      if (
        [...studios.values()].some(
          ({ visible }) => visible.modelId && modelPath(visible.modelId) === filePath,
        ) ||
        [...assemblies.values()].some(
          ({ picture }) => picture?.modelId && modelPath(picture.modelId) === filePath,
        )
      )
        continue;
      if ([...building].some((shapes) => shapes.some((id) => id && modelPath(id) === filePath)))
        continue;
      // Before the file, or a panel that asks for it would hear of a broken disk and not of a lost shape.
      for (const threadId of spareFor)
        yield* update(threadId, ({ milestones = [], ...models }) => ({
          ...models,
          milestones: milestones.filter(({ modelId }) => modelPath(modelId) !== filePath),
        }));
      yield* fs.remove(filePath);
      total -= bytes;
    }
  }).pipe(
    files.withPermit,
    Effect.catchCause((cause) => Effect.logWarning("CAD model cleanup failed.", { cause })),
    Effect.withSpan("CadModels.cleanUp"),
    // Of its own, so that whoever began it can leave at once and it still ends with the permit. Node goes on
    // removing a file for someone who has left, and by then another one could have saved it again.
    Effect.forkIn(scope),
  );
  const cleanUp = startCleanup.pipe(Effect.flatMap(Fiber.join));

  type SaveInput = Parameters<CadModels["Service"]["save"]>[0];

  /** Runs the model worker and gives what it prints, or null when it fails. */
  const runWorker = Effect.fn("CadModels.runWorker")(function* (args: ReadonlyArray<string>) {
    const { code, stdout, stderr } = yield* spawnAndCollect(
      node,
      ChildProcess.make(
        node,
        [...(fromSource ? ["--experimental-strip-types"] : []), worker, ...args],
        { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" } },
      ),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout(BUILD_TIMEOUT),
    );
    if (code === 0) return stdout.trim();
    yield* Effect.logError("Could not build a CAD model.", { code, stderr });
    return null;
  }, builds.withPermit);

  /**
   * Builds the file in `folder`. Returns null if it cannot be drawn. `modelId` is the hash of its bytes,
   * or null when there are no parts and so no file.
   */
  const build = Effect.fn("CadModels.build")(function* (
    input: OnshapeShape & Partial<Pick<SaveInput, "faceFeatureIds" | "bodyQueries">>,
    folder: string,
  ) {
    const inFolder = (name: string) => path.join(folder, name);
    const output = inFolder("model.cadm");
    const details: ModelDetails = {
      partColors: Object.fromEntries(input.partColors),
      solidParts: Object.fromEntries(input.solidParts),
      faceFeatureIds: Object.fromEntries(input.faceFeatureIds ?? []),
      bodyQueries: input.bodyQueries,
    };
    yield* fs.writeFile(inFolder("faces.glb"), input.facesGlb);
    if (input.edgesJson !== null) yield* fs.writeFile(inFolder("edges.json"), input.edgesJson);
    yield* fs.writeFileString(inFolder("details.json"), yield* encodeDetails(details));
    const printed = yield* runWorker(
      ["faces.glb", input.edgesJson && "edges.json", "details.json", "model.cadm"].map((name) =>
        name === null ? "" : inFolder(name),
      ),
    );
    if (printed === null) return null;
    return { output, modelId: printed === "empty" ? null : printed };
  });

  /** Moves a finished file into place, unless the same one is there already. */
  const publish = Effect.fn("CadModels.publish")(function* (output: string, target: string) {
    const { size } = yield* fs.stat(output);
    if ((yield* fs.exists(target)) && (yield* fs.stat(target)).size === size) return;
    yield* fs.rename(output, target);
    // Windows cannot open folders, and needs no sync for a rename to last.
    yield* fs.open(modelsDir, { flag: "r" }).pipe(
      Effect.flatMap((directory) => directory.sync),
      Effect.scoped,
      Effect.ignore,
    );
  });

  /** Beside the models, so that a finished file can be renamed into place. */
  const makeBuildFolder = Effect.gen(function* () {
    yield* fs.makeDirectory(modelsDir, { recursive: true });
    return yield* fs.makeTempDirectoryScoped({ directory: modelsDir, prefix: BUILD_PREFIX });
  });

  const save = Effect.fn("CadModels.save")(
    function* (input: SaveInput) {
      const { threadId, source, microversionId } = input;
      const dropsBefore = dropsOf(source);
      const folder = yield* makeBuildFolder;
      const built = yield* build(input, folder);
      if (built === null) return yield* new CadRequestError({ reason: "no-model" });
      const { output, modelId } = built;
      const file = yield* Effect.gen(function* () {
        if (dropsOf(source) !== dropsBefore)
          return yield* new CadRequestError({ reason: "no-model" });
        const saved = modelId === null ? null : { modelId, microversionId };
        if (saved) yield* publish(output, modelPath(saved.modelId));
        const syncedStoredAt = DateTime.formatIso(yield* DateTime.now);
        // Last, because once it is recorded the save has happened.
        const described = saved && (yield* describe({ ...saved, source }));
        yield* update(threadId, (models) => {
          if (source._tag === "batch" && input.comparisonOnly)
            return models.batch?.batchId === source.batchId
              ? { ...models, batch: { ...models.batch, comparing: modelId } }
              : models;
          return source._tag === "synced"
            ? {
                ...models,
                synced: saved,
                syncedBase: source.base,
                drawingBefore: drawingBefore(models, source.base),
                syncedStoredAt,
                // An empty list can also be one that Onshape did not give.
                partsWithoutShape: saved ? 0 : input.solidParts.size || null,
                ...withoutCompared(models, input.isSamePart ?? false),
              }
            : {
                ...models,
                [input.preview ? "preview" : "batch"]: saved && {
                  ...saved,
                  batchId: source.batchId,
                },
              };
        });
        return described;
      }).pipe(files.withPermit);
      yield* cleanUp;
      return file;
    },
    Effect.scoped,
    Effect.catchIf(
      (error) => error._tag !== "CadRequestError",
      (cause) =>
        Effect.logError("Could not save a CAD model.", { cause }).pipe(
          Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
        ),
    ),
  );

  const keepPreview: CadModels["Service"]["keepPreview"] = Effect.fn("CadModels.keepPreview")(
    function* ({ threadId, batchId, modelId }) {
      const { preview } = yield* readThreadModels(yield* threadPath(threadId));
      if (
        preview?.batchId !== batchId ||
        preview.modelId !== modelId ||
        !(yield* fs.exists(modelPath(modelId)))
      )
        return false;
      yield* update(threadId, (models) => ({ ...models, batch: preview, preview: null }));
      return true;
    },
    files.withPermit,
    Effect.orElseSucceed(() => false),
  );

  const syncedCopies = Effect.fn("CadModels.syncedCopies")(
    function* (base: CadModelBase) {
      const found = [];
      for (const name of yield* fs.readDirectory(threadsDir)) {
        if (!name.endsWith(".json")) continue;
        const record = yield* readThreadModels(path.join(threadsDir, name)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (record?.synced?.microversionId !== base.microversionId || !isOfBase(record, base))
          continue;
        const { modelId } = record.synced;
        if (yield* fs.exists(modelPath(modelId)))
          found.push({ syncedThreadId: record.threadId, modelId });
      }
      return found;
    },
    Effect.orElseSucceed(() => []),
  );

  const adoptSynced: CadModels["Service"]["adoptSynced"] = Effect.fn("CadModels.adoptSynced")(
    function* ({ threadId, base, from, retain }) {
      const record = yield* readThreadModels(
        yield* threadPath("syncedThreadId" in from ? from.syncedThreadId : threadId),
      );
      const modelId =
        "syncedThreadId" in from
          ? isOfBase(record, base) && record.synced?.modelId === from.modelId && from.modelId
          : "before" in from
            ? from.before.elementId === base.elementId &&
              isOfBase(record, from.before) &&
              record.synced?.modelId
            : record.batch?.batchId === from.batchId &&
              record.batch.modelId === from.modelId &&
              from.modelId;
      if (!modelId || !(yield* fs.exists(modelPath(modelId)))) return false;
      const syncedStoredAt = DateTime.formatIso(yield* DateTime.now);
      yield* update(threadId, (models) => ({
        ...models,
        synced: { modelId, microversionId: base.microversionId },
        syncedBase: base,
        drawingBefore: drawingBefore(models, base, retain),
        syncedStoredAt,
        partsWithoutShape: 0,
        ...withoutCompared(models, true),
      }));
      return true;
    },
    files.withPermit,
    Effect.orElseSucceed(() => false),
  );

  const publishDetails = Effect.fnUntraced(function* (folder: string, file: Uint8Array) {
    const output = path.join(folder, "model.cadm");
    yield* fs.writeFile(output, file);
    yield* fs.open(output, { flag: "r+" }).pipe(
      Effect.flatMap((written) => written.sync),
      Effect.scoped,
    );
    const next = NodeCrypto.createHash("sha256").update(file).digest("hex");
    yield* publish(output, modelPath(next));
    return next;
  });

  const noteFaceMakers: CadModels["Service"]["noteFaceMakers"] = Effect.fn(
    "CadModels.noteFaceMakers",
  )(
    function* ({ threadId, base, faceFeatureIds, bodyQueries }) {
      const record = yield* readThreadModels(yield* threadPath(threadId));
      if (!record.synced || !isOfBase(record, base)) return false;
      const original = yield* fs.readFile(modelPath(record.synced.modelId));
      const file = withPartDetails(
        original,
        (part) =>
          faceFeatureIds
            ? {
                ...part,
                faceFeatureIds: part.faceIds.map((id) => faceFeatureIds.get(id) ?? []),
              }
            : part,
        bodyQueries,
      );
      const modelId = yield* publishDetails(yield* makeBuildFolder, file);
      if (modelId === record.synced.modelId) return true;
      const syncedStoredAt = DateTime.formatIso(yield* DateTime.now);
      yield* update(threadId, (models) => ({
        ...models,
        synced: { modelId, microversionId: base.microversionId },
        syncedStoredAt,
      }));
      return true;
    },
    files.withPermit,
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  );

  const lookBatch: CadModels["Service"]["lookBatch"] = Effect.fn("CadModels.lookBatch")(
    function* ({ threadId, batchId, looks }) {
      const recordPath = yield* threadPath(threadId);
      const folder = yield* makeBuildFolder;
      const modelId = yield* Effect.gen(function* () {
        const { batch } = yield* readThreadModels(recordPath);
        if (batch?.batchId !== batchId) return null;
        const file = withPartLooks(yield* fs.readFile(modelPath(batch.modelId)), ({ partId }) =>
          looks.get(partId),
        );
        const next = yield* publishDetails(folder, file);
        yield* update(threadId, (models) =>
          models.batch?.batchId === batchId
            ? { ...models, batch: { ...models.batch, modelId: next } }
            : models,
        );
        return next;
      }).pipe(files.withPermit);
      yield* cleanUp;
      return modelId;
    },
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logError("Could not name the parts of a CAD model.", { cause }).pipe(
        Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
      ),
    ),
  );

  const dropFailed = (cause: unknown) =>
    Effect.logError("Could not drop a CAD model.", { cause }).pipe(
      Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
    );

  const dropSynced: CadModels["Service"]["dropSynced"] = Effect.fn("CadModels.dropSynced")(
    function* ({ threadId, base, partsWithoutShape, isSamePart, retain }) {
      const syncedBase = base && {
        elementId: base.elementId,
        microversionId: base.microversionId,
      };
      const syncedStoredAt = DateTime.formatIso(yield* DateTime.now);
      yield* update(threadId, (models) =>
        models.synced === null &&
        !models.local &&
        !models.milestone &&
        !models.milestones?.length &&
        matchOf(models, base) === "same"
          ? models
          : {
              ...models,
              synced: null,
              syncedBase,
              drawingBefore: drawingBefore(models, base, retain),
              syncedStoredAt,
              partsWithoutShape,
              ...withoutCompared(models, isSamePart),
            },
      ).pipe(files.withPermit);
      yield* cleanUp;
    },
    Effect.catch(dropFailed),
  );

  const dropBatch = Effect.fn("CadModels.dropBatch")(function* ({
    threadId,
    batchId,
  }: CadBatchInput) {
    let isGone = false;
    yield* Effect.gen(function* () {
      drops.set(batchId, (drops.get(batchId) ?? 0) + 1);
      yield* update(threadId, (models) => {
        const batch = models.batch?.batchId === batchId;
        const preview = models.preview?.batchId === batchId;
        isGone = batch || preview;
        if (batch) return { ...models, batch: null };
        return preview ? { ...models, preview: null } : models;
      });
    }).pipe(files.withPermit);
    if (isGone) yield* cleanUp;
  }, Effect.catch(dropFailed));

  const localFailed = (cause: unknown) =>
    Effect.logError("Could not store a local CAD model.", { cause }).pipe(
      Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
    );

  const readShapes = Effect.fnUntraced(function* (threadId: ThreadId, base: CadModelBase | null) {
    const recordPath = yield* threadPath(threadId);
    if (!(yield* fs.exists(recordPath)))
      return {
        onshapePath: null,
        synced: "not-noted" as const,
        storedAt: null,
        partsWithoutShape: 0,
        localRevision: null,
        milestoneId: null,
      };
    const models = yield* readThreadModels(recordPath);
    const { local, milestone } = models;
    const synced = matchOf(models, base);
    return {
      onshapePath: synced !== "other" && models.synced ? modelPath(models.synced.modelId) : null,
      synced,
      ...(base &&
        isOfBase(models, base) &&
        !models.synced &&
        models.partsWithoutShape === null && { referencePending: true as const }),
      storedAt: (synced === "same" && models.syncedStoredAt) || null,
      ...(synced === "same" && models.synced && { shapeModelId: models.synced.modelId }),
      ...(synced === "same" &&
        models.synced &&
        models.drawingBefore && {
          beforeSend: {
            ...models.drawingBefore.retained,
            path: modelPath(models.drawingBefore.modelId),
          },
        }),
      partsWithoutShape: (isOfBase(models, base) && models.partsWithoutShape) || 0,
      localRevision: local?.draftRevision ?? null,
      milestoneId: milestone?.milestoneId ?? null,
    };
  });
  const shapesOf = Effect.fn("CadModels.shapesOf")(readShapes, Effect.catch(localFailed));

  const saveLocal: CadModels["Service"]["saveLocal"] = Effect.fn("CadModels.saveLocal")(function* ({
    threadId,
    source,
    modelPath: output,
    base,
    comparedWith,
    picture,
    keep,
  }) {
    const isSaved = yield* Effect.gen(function* () {
      if (picture && source._tag === "local") {
        yield* publish(output, modelPath(source.modelId));
        studios.set(threadId, { source, visible: picture });
        return true;
      }
      if ((yield* readShapes(threadId, base)).onshapePath !== comparedWith) return false;
      // Before a thread's first model there is no folder yet.
      yield* fs.makeDirectory(modelsDir, { recursive: true });
      const { modelId } = source;
      yield* publish(output, modelPath(modelId));
      const byteLength = Number((yield* fs.stat(modelPath(modelId))).size);
      yield* update(threadId, (models) => {
        if (source._tag === "local")
          return {
            ...models,
            local: {
              modelId,
              draftRevision: source.draftRevision,
              ...(keep && { result: keep.result }),
            },
          };
        const { milestoneId } = source;
        return lookedAt(
          models,
          source,
          keep ? { modelId, milestoneId, byteLength, ...keep } : null,
        );
      });
      return true;
    }).pipe(files.withPermit);
    // The local reference already protects this file. Reclaim old previews
    // under the same permit without holding up a partial drawing.
    if (!picture) {
      if (source._tag === "local" && !keep) yield* startCleanup;
      else yield* cleanUp;
    }
    return isSaved;
  }, Effect.catch(localFailed));

  const keptMilestone: CadModels["Service"]["keptMilestone"] = Effect.fn("CadModels.keptMilestone")(
    function* (threadId, milestoneId, madeOf) {
      return yield* Effect.gen(function* () {
        const recordPath = yield* threadPath(threadId);
        if (!(yield* fs.exists(recordPath))) return null;
        const { milestones = [] } = yield* readThreadModels(recordPath);
        const found = milestones.find((one) => one.milestoneId === milestoneId);
        if (found === undefined || (madeOf !== null && found.madeOf !== madeOf)) return null;
        if (!(yield* fs.exists(modelPath(found.modelId)))) return null;
        const { modelId, result } = found;
        yield* update(threadId, (models) => lookedAt(models, found, found));
        return { modelId, result };
      }).pipe(files.withPermit);
    },
    Effect.catch(localFailed),
  );

  const noteDraftShape: CadModels["Service"]["noteDraftShape"] = Effect.fn(
    "CadModels.noteDraftShape",
  )(
    function* ({ threadId, milestoneId, draftRevision, unchanged }) {
      const recordPath = yield* threadPath(threadId);
      if (!(yield* fs.exists(recordPath))) return;
      const models = yield* readThreadModels(recordPath);
      const { local, synced } = models;
      const found =
        local?.draftRevision === draftRevision && local.result !== undefined
          ? { modelId: local.modelId, result: local.result }
          : unchanged && synced && matchOf(models, unchanged.base) === "same"
            ? { modelId: synced.modelId, result: unchanged.describe(synced.modelId) }
            : null;
      if (found === null || !(yield* fs.exists(modelPath(found.modelId)))) return;
      const byteLength = Number((yield* fs.stat(modelPath(found.modelId))).size);
      // Nobody has asked for this one, so it must not cost all the others their place.
      if (byteLength > MAX_KEPT_BYTES) return;
      const note = { ...found, milestoneId, madeOf: NOTED, byteLength };
      yield* update(threadId, ({ milestones = [], ...others }) => ({
        ...others,
        // One of the same id is from an edit that was never saved.
        milestones: [
          ...fittingBeside(
            note,
            milestones.filter((one) => one.milestoneId !== milestoneId),
          ),
          note,
        ],
      }));
    },
    files.withPermit,
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not note the shape before a message.", { cause }),
    ),
  );

  const keptMilestones: CadModels["Service"]["keptMilestones"] = Effect.fn(
    "CadModels.keptMilestones",
  )(function* (threadId) {
    const recordPath = yield* threadPath(threadId);
    if (!(yield* fs.exists(recordPath))) return new Set<CadMilestoneId>();
    const { milestones = [] } = yield* readThreadModels(recordPath);
    const here = yield* Effect.filter(milestones, ({ modelId }) => fs.exists(modelPath(modelId)));
    return new Set(here.map(({ milestoneId }) => milestoneId));
  }, Effect.catch(localFailed));

  const dropLocal: CadModels["Service"]["dropLocal"] = Effect.fn("CadModels.dropLocal")(function* (
    threadId,
    of,
  ) {
    yield* update(threadId, (models) => {
      if (of._tag === "local") return models.local ? { ...models, local: null } : models;
      return models.milestone || models.milestones?.length
        ? lookedAt(models, { ...of, modelId: null }, null)
        : models;
    }).pipe(files.withPermit);
  }, Effect.catch(localFailed));

  const read: CadModels["Service"]["read"] = Effect.fn("CadModels.read")(
    function* ({ threadId, source }) {
      const recordPath = yield* threadPath(threadId);
      if (!(yield* fs.exists(recordPath)))
        return yield* new CadRequestError({ reason: "no-model" });
      const models = yield* readThreadModels(recordPath);
      const { synced, batch, local, milestone } = models;
      if (source._tag === "synced" && matchOf(models, source.base) === "other")
        return yield* new CadRequestError({ reason: "no-model" });
      if (source._tag === "local" || source._tag === "milestone") {
        const { modelId } = source;
        const studio = studios.get(threadId);
        if (
          source._tag === "local" &&
          studio?.source.draftRevision === source.draftRevision &&
          studio.source.modelId === modelId &&
          studio.visible.modelId === modelId
        )
          return yield* describe({ modelId, source });
        const kept =
          source._tag === "local"
            ? local
            : [milestone, ...(models.milestones ?? [])].find(
                (one) => one?.milestoneId === source.milestoneId && one.modelId === modelId,
              );
        // Built again since, it can hold more or less than whoever asks was told.
        if (kept?.modelId !== modelId) return yield* new CadRequestError({ reason: "no-model" });
        return yield* describe({ modelId, source });
      }
      const model =
        source._tag === "synced"
          ? synced
          : ([batch, models.preview].find((one) => one?.batchId === source.batchId) ?? null);
      if (model === null) return yield* new CadRequestError({ reason: "no-model" });
      const { modelId, microversionId } = model;
      return yield* describe({ modelId, microversionId, source });
    },
    // A cleanup may remove what the record named a moment ago.
    files.withPermit,
    Effect.catchIf(
      (error) => error._tag !== "CadRequestError",
      (cause) =>
        Effect.logError("Could not read a thread's CAD model.", { cause }).pipe(
          Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
        ),
    ),
  );

  const useShape = (threadId: ThreadId, modelId: string) =>
    update(threadId, (models) => {
      const { modelId: last = null, shapes = [] } = models.assembly ?? {};
      return shapes.includes(modelId)
        ? models
        : {
            ...models,
            assembly: { ...models.assembly, modelId: last, shapes: [...shapes, modelId] },
          };
    }).pipe(Effect.andThen(Effect.sync(() => assemblyOf(threadId).asked.set(modelId, ++lastTurn))));

  const saveShape: CadShapes["Service"]["saveShape"] = Effect.fn("CadShapes.saveShape")(
    function* ({ threadId, ...shape }) {
      const startedAt = ++lastTurn;
      const built = yield* build(shape, yield* makeBuildFolder);
      if (built === null) return yield* new CadRequestError({ reason: "no-model" });
      const { output, modelId } = built;
      if (modelId === null) return null;
      yield* Effect.gen(function* () {
        if (threadId !== null && assemblyOf(threadId).droppedAt > startedAt)
          return yield* new CadRequestError({ reason: "no-model" });
        yield* publish(output, modelPath(modelId));
        if (threadId !== null) yield* useShape(threadId, modelId);
      }).pipe(Effect.uninterruptible, files.withPermit);
      yield* cleanUp;
      return modelId;
    },
    Effect.scoped,
    Effect.catchIf((error) => error._tag !== "CadRequestError", localFailed),
  );

  const keepShape: CadShapes["Service"]["keepShape"] = Effect.fn("CadShapes.keepShape")(
    function* ({ threadId, modelId }) {
      if (!(yield* fs.exists(modelPath(modelId)))) return false;
      yield* useShape(threadId, modelId);
      return true;
    },
    Effect.uninterruptible,
    files.withPermit,
    Effect.catch(localFailed),
  );

  const pinShape: CadShapes["Service"]["pinShape"] = Effect.fn("CadShapes.pinShape")(
    function* ({ threadId, modelId }) {
      if (!(yield* fs.exists(modelPath(modelId)))) return false;
      yield* update(threadId, (models) =>
        models.pinned?.includes(modelId)
          ? models
          : { ...models, pinned: [...(models.pinned ?? []), modelId] },
      );
      return true;
    },
    Effect.uninterruptible,
    files.withPermit,
    Effect.catch(localFailed),
  );

  const saveAssembly: CadShapes["Service"]["saveAssembly"] = Effect.fn("CadShapes.saveAssembly")(
    function* ({
      threadId,
      pieces,
      shapes,
      movable,
      isWhole,
      isUnconfirmed,
      draftOf,
      picture,
      whenSaved,
    }) {
      const startedAt = ++lastTurn;
      // An older save may end during this one, and drop them. They become this thread's only with the result.
      const given = [...shapes];
      yield* Effect.acquireRelease(
        Effect.sync(() => building.add(given)),
        () => Effect.sync(() => building.delete(given)),
      );
      const folder = yield* makeBuildFolder;
      const [request, output] = ["robot.json", "robot.cadm"].map((name) => path.join(folder, name));
      const wanted: RobotRequest = {
        pieces,
        movable,
        shapes: shapes.map((modelId, index) =>
          picture && index === shapes.length - 1 ? picture.path : modelId && modelPath(modelId),
        ),
      };
      yield* fs.writeFileString(request!, yield* encodeDetails(wanted));
      const printed = yield* runWorker(["robot", request!, output!]);
      if (printed === null) return yield* new CadRequestError({ reason: "no-model" });
      const answer = yield* decodeRobotAnswer(printed);
      // A rejected replacement must not evict the previous drawing.
      if (draftOf && answer.missing.some((id) => !draftOf.missing.includes(id)))
        return { ...answer, modelId: null };
      const { modelId } = answer;
      if (picture) {
        if (!modelId || answer.missing.length) return { ...answer, modelId: null };
        yield* files.withPermit(
          Effect.gen(function* () {
            const now = assemblyOf(threadId);
            if (now.droppedAt > startedAt)
              return yield* new CadRequestError({ reason: "no-model" });
            yield* publish(output!, modelPath(modelId));
            now.picture = picture.visible;
          }),
        );
        return answer;
      }
      if (modelId === null && isUnconfirmed) return answer;
      const commit = Effect.gen(function* () {
        const now = assemblyOf(threadId);
        if (Math.max(now.droppedAt, now.savedAt) > startedAt)
          return yield* new CadRequestError({ reason: "no-model" });
        if (modelId !== null) yield* publish(output!, modelPath(modelId));
        if (draftOf !== undefined) {
          if (modelId === null) return;
          let kept = false;
          yield* update(threadId, (models) => {
            if (models.assembly?.modelId !== draftOf.modelId) return models;
            kept = true;
            return { ...models, assembly: { ...models.assembly, draftModelId: modelId } };
          });
          if (!kept) return yield* new CadRequestError({ reason: "no-model" });
          return yield* whenSaved(answer);
        }
        const needed = new Set(shapes.flatMap((shape) => shape ?? []));
        // Whoever asked may not have come to say so yet.
        for (const [shape, at] of now.asked) if (!isWhole || at > startedAt) needed.add(shape);
        yield* update(threadId, (models) => ({
          ...models,
          assembly: { modelId, shapes: [...needed] },
        }));
        now.savedAt = startedAt;
        if (isWhole)
          for (const [shape, at] of now.asked) if (at < startedAt) now.asked.delete(shape);
        yield* whenSaved(answer);
      }).pipe(Effect.uninterruptible, files.withPermit);
      if (draftOf) {
        if (!(yield* draftOf.whileCurrent(commit))) return { ...answer, modelId: null };
      } else yield* commit;
      yield* cleanUp;
      return answer;
    },
    Effect.scoped,
    Effect.catchIf((error) => error._tag !== "CadRequestError", localFailed),
  );

  const holdDraft: CadShapes["Service"]["holdDraft"] = (threadId, baseModelId, modelId) => {
    const held = [modelId];
    building.add(held);
    return {
      release: () => void building.delete(held),
      restore: Effect.gen(function* () {
        if (!building.has(held) || !(yield* fs.exists(modelPath(modelId)))) return false;
        let restored = false;
        yield* update(threadId, (models) => {
          if (models.assembly?.modelId !== baseModelId) return models;
          restored = true;
          return { ...models, assembly: { ...models.assembly, draftModelId: modelId } };
        });
        return restored;
      }).pipe(files.withPermit, Effect.catch(localFailed)),
    };
  };

  const readAssembly: CadShapes["Service"]["readAssembly"] = Effect.fn("CadShapes.readAssembly")(
    function* ({ threadId, draftModelId }) {
      const recordPath = yield* threadPath(threadId);
      const record = (yield* fs.exists(recordPath)) ? yield* readThreadModels(recordPath) : null;
      const modelId =
        draftModelId === undefined ? record?.assembly?.modelId : record?.assembly?.draftModelId;
      if (draftModelId !== undefined && draftModelId === assemblies.get(threadId)?.picture?.modelId)
        return { ...(yield* locate(draftModelId)), source: { _tag: "assembly" as const } };
      if (draftModelId !== undefined && draftModelId !== modelId)
        return yield* new CadRequestError({ reason: "no-model" });
      if (!modelId) return yield* new CadRequestError({ reason: "no-model" });
      return { ...(yield* locate(modelId)), source: { _tag: "assembly" as const } };
    },
    Effect.catchIf((error) => error._tag !== "CadRequestError", localFailed),
  );

  const dropAssembly: CadShapes["Service"]["dropAssembly"] = Effect.fn("CadShapes.dropAssembly")(
    function* ({ threadId }) {
      const droppedAt = ++lastTurn;
      yield* Effect.gen(function* () {
        const now = assemblyOf(threadId);
        if (now.savedAt > droppedAt) return;
        delete now.picture;
        now.droppedAt = droppedAt;
        now.asked.clear();
        yield* update(threadId, (models) =>
          models.assembly ? { ...models, assembly: null } : models,
        );
      }).pipe(Effect.uninterruptible, files.withPermit);
      yield* cleanUp;
    },
    Effect.catch(dropFailed),
  );

  yield* forkParked(cleanUp.pipe(Effect.repeat(Schedule.spaced("1 hour"))));

  return Context.make(
    CadModels,
    CadModels.of({
      read,
      save,
      keepPreview,
      syncedCopies,
      adoptSynced,
      noteFaceMakers,
      lookBatch,
      saveLocal,
      dropLocal,
      keptMilestone,
      noteDraftShape,
      keptMilestones,
      keptChanges: Stream.fromPubSub(keptChanges),
      shapesOf,
      dropSynced,
      dropBatch,
    }),
  ).pipe(
    Context.add(
      CadShapes,
      CadShapes.of({
        saveShape,
        keepShape,
        pinShape,
        saveAssembly,
        holdDraft,
        readAssembly,
        dropAssembly,
      }),
    ),
  );
});

export const layer = Layer.effectContext(make);
