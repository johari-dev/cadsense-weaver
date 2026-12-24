import {
  type CadBatchInput,
  CadBatchId,
  type CadColor,
  type CadLocalError,
  CadMilestoneId,
  type CadModelFile,
  type CadModelSource,
  type CadOnshapeModelFile,
  CadModelBase,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SqlClient from "effect/sql/SqlClient";

import { issueCadModelUrl } from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { cadModelPath } from "./modelPath.ts";
import type { ModelDetails } from "./writeModelFile.ts";

/** Past this, models no thread uses go at once. Models in use always stay. */
const SIZE_LIMIT_BYTES = 2 * 1024 ** 3;
/** A client may still be downloading the model that a sync just replaced. */
const UNUSED_KEEP_MS = 24 * 60 * 60_000;

/** Folders of builds in progress. */
const BUILD_PREFIX = "build-";
/** Far longer than any recorded part needs, so one stuck build cannot hold up the next forever. */
const BUILD_TIMEOUT = "5 minutes";

/** What this computer rebuilt, and Onshape has not seen. */
type LocalSource = Extract<CadModelSource, { readonly _tag: "local" | "milestone" }>;

/** Ready-to-draw model files, one per distinct model, shared by the threads that show it. */
export class CadModels extends Context.Service<
  CadModels,
  {
    readonly read: (input: CadReadModelInput) => Effect.Effect<CadModelFile, CadLocalError>;
    /**
     * Builds a model from Onshape's answers, unparsed and both at the same level of detail. A thread
     * keeps one synced model and one batch model side by side; each save replaces only its own kind,
     * and a failed one replaces nothing. Null when there are no parts: then the thread has no model
     * of that kind.
     */
    readonly save: (input: {
      readonly threadId: ThreadId;
      readonly source: CadOnshapeModelFile["source"];
      readonly microversionId: OnshapeMicroversionId;
      /** Binary glTF with a node per face and face appearances. */
      readonly facesGlb: Uint8Array;
      /** The tessellated edges, as JSON. */
      readonly edgesJson: Uint8Array;
      /** By part id, used where the glTF is white, as it is for parts on Onshape's automatic color. */
      readonly partColors: ReadonlyMap<string, CadColor>;
      /** By part id, whether it is a solid and not a surface. Unknown parts are left out. */
      readonly solidParts: ReadonlyMap<string, boolean>;
      /** By face id, the features that made the face, earliest first. Unknown faces are left out. */
      readonly faceFeatureIds: ReadonlyMap<string, ReadonlyArray<OnshapeFeatureId>>;
    }) => Effect.Effect<CadModelFile | null, CadLocalError>;
    /** For a copy that Onshape has no model of: of `base`, or of a part that was started here. */
    readonly dropSynced: (
      input: CadThreadInput & { readonly base: CadModelBase | null },
    ) => Effect.Effect<void, CadLocalError>;
    /**
     * Takes over the file at `modelPath`, whose hash is the source's `modelId`, as the thread's model
     * of the draft or of a milestone. Says false, and keeps nothing, when `comparedWith` is no longer
     * Onshape's shape of `base` in `shapesOf`. For the same reason both go when a synced one is saved or dropped.
     */
    readonly saveLocal: (input: {
      readonly threadId: ThreadId;
      readonly source: LocalSource;
      readonly modelPath: string;
      readonly base: CadModelBase | null;
      readonly comparedWith: string | null;
    }) => Effect.Effect<boolean, CadLocalError>;
    readonly dropLocal: (
      threadId: ThreadId,
      kind: LocalSource["_tag"],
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
        /** When the shape of `base` was stored, null when that is not noted or it is not here. */
        readonly storedAt: string | null;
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
 * Whether the synced model is of the base that is asked about. With `other`, what Onshape has to draw
 * for that base is not known. `not-noted` is for records from before it was kept: nothing speaks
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
  /** What `synced` is of, also when that has nothing to draw. Absent in records from before it was kept. */
  syncedBase: Schema.optionalKey(Schema.NullOr(CadModelBase)),
  /** When that was. */
  syncedStoredAt: Schema.optionalKey(Schema.String),
  batch: Schema.NullOr(Schema.Struct({ ...savedModel, batchId: CadBatchId })),
  /** The draft as rebuilt on this computer. Absent in records from before there was one. */
  local: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ modelId: savedModel.modelId, draftRevision: NonNegativeInt })),
  ),
  /** The milestone last rebuilt on this computer. */
  milestone: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ modelId: savedModel.modelId, milestoneId: CadMilestoneId })),
  ),
});
type ThreadModels = typeof ThreadModels.Type;
/** Both were compared with the synced model, and go with it. */
const NOTHING_LOCAL = { local: null, milestone: null };
const matchOf = ({ synced, syncedBase }: ThreadModels, base: CadModelBase | null): SyncedMatch => {
  if (syncedBase === undefined)
    return synced === null || synced.microversionId === base?.microversionId
      ? "not-noted"
      : "other";
  return syncedBase?.elementId === base?.elementId &&
    syncedBase?.microversionId === base?.microversionId
    ? "same"
    : "other";
};
const ThreadModelsJson = Schema.fromJsonString(ThreadModels);
const encodeDetails = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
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
  // A cleanup must not run between writing a model and recording who uses it.
  const files = yield* Semaphore.make(1);
  // One at a time: each may need hundreds of megabytes.
  const builds = yield* Semaphore.make(1);

  /** How often each batch's model was dropped, so a build that began before the last drop is not kept. */
  const drops = new Map<CadBatchId, number>();
  const dropsOf = (source: CadOnshapeModelFile["source"]) =>
    source._tag === "batch" ? (drops.get(source.batchId) ?? 0) : 0;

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
  const startUnusedAge = Effect.fnUntraced(function* (
    models: ReadonlyArray<{ readonly modelId: string } | null | undefined>,
  ) {
    const now = (yield* Clock.currentTimeMillis) / 1000;
    for (const model of models) {
      if (model) yield* fs.utimes(modelPath(model.modelId), now, now).pipe(Effect.ignore);
    }
  });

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
      yield* startUnusedAge([before.synced, before.batch, before.local, before.milestone]);
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const describe = Effect.fn("CadModels.describe")(function* (
    model:
      | Pick<CadOnshapeModelFile, "modelId" | "microversionId" | "source">
      | { readonly modelId: string; readonly source: LocalSource },
  ) {
    const { size } = yield* fs.stat(modelPath(model.modelId));
    const relativeUrl = yield* issueCadModelUrl(model.modelId).pipe(
      Effect.provideService(AssetSigner.AssetSigner, signer),
    );
    return { ...model, relativeUrl, byteLength: Number(size) } satisfies CadModelFile;
  });

  /** Runs at startup, every hour and after each change. */
  const cleanUp = Effect.gen(function* () {
    if (!(yield* fs.exists(modelsDir))) return;
    const now = yield* Clock.currentTimeMillis;
    const deletedThreads = new Set(
      (yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NOT NULL
      `).map((row) => row.threadId),
    );
    const used = new Set<string>();
    const records = (yield* fs.exists(threadsDir)) ? yield* fs.readDirectory(threadsDir) : [];
    for (const name of records) {
      if (!name.endsWith(".json")) continue;
      const filePath = path.join(threadsDir, name);
      // Without knowing what every thread uses, no model is safe to delete, so a failure ends here.
      const { threadId, synced, batch, local, milestone } = yield* readThreadModels(filePath);
      if (deletedThreads.has(threadId)) {
        yield* fs.remove(filePath);
        yield* startUnusedAge([synced, batch, local, milestone]);
      } else
        for (const model of [synced, batch, local, milestone])
          if (model) used.add(modelPath(model.modelId));
    }

    const unused: Array<{ filePath: string; bytes: number; since: number }> = [];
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
      if (!used.has(filePath)) unused.push({ filePath, bytes: Number(info.size), since });
    }
    for (const { filePath, bytes, since } of unused.toSorted((a, b) => a.since - b.since)) {
      if (total <= SIZE_LIMIT_BYTES && now - since < UNUSED_KEEP_MS) break;
      yield* fs.remove(filePath);
      total -= bytes;
    }
  }).pipe(
    files.withPermit,
    Effect.catchCause((cause) => Effect.logWarning("CAD model cleanup failed.", { cause })),
    Effect.withSpan("CadModels.cleanUp"),
  );

  type SaveInput = Parameters<CadModels["Service"]["save"]>[0];

  /**
   * Builds the file in `folder`. Returns null if it cannot be drawn. `modelId` is the hash of its bytes,
   * or null when there are no parts and so no file.
   */
  const build = Effect.fn("CadModels.build")(function* (input: SaveInput, folder: string) {
    const inFolder = (name: string) => path.join(folder, name);
    const output = inFolder("model.cadm");
    const details: ModelDetails = {
      partColors: Object.fromEntries(input.partColors),
      solidParts: Object.fromEntries(input.solidParts),
      faceFeatureIds: Object.fromEntries(input.faceFeatureIds),
    };
    yield* fs.writeFile(inFolder("faces.glb"), input.facesGlb);
    yield* fs.writeFile(inFolder("edges.json"), input.edgesJson);
    yield* fs.writeFileString(inFolder("details.json"), yield* encodeDetails(details));
    const { code, stdout, stderr } = yield* spawnAndCollect(
      node,
      ChildProcess.make(
        node,
        [
          ...(fromSource ? ["--experimental-strip-types"] : []),
          worker,
          ...["faces.glb", "edges.json", "details.json", "model.cadm"].map(inFolder),
        ],
        { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" } },
      ),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeout(BUILD_TIMEOUT),
    );
    const printed = stdout.trim();
    if (code === 0) return { output, modelId: printed === "empty" ? null : printed };
    yield* Effect.logError("Could not build a CAD model.", { code, stderr });
    return null;
  }, builds.withPermit);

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

  const save = Effect.fn("CadModels.save")(
    function* (input: SaveInput) {
      const { threadId, source, microversionId } = input;
      const dropsBefore = dropsOf(source);
      yield* fs.makeDirectory(modelsDir, { recursive: true });
      // Beside the models, so the finished file can be renamed into place.
      const folder = yield* fs.makeTempDirectoryScoped({
        directory: modelsDir,
        prefix: BUILD_PREFIX,
      });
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
        yield* update(threadId, (models) =>
          source._tag === "synced"
            ? {
                ...models,
                synced: saved,
                syncedBase: source.base,
                syncedStoredAt,
                ...NOTHING_LOCAL,
              }
            : { ...models, batch: saved && { ...saved, batchId: source.batchId } },
        );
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

  const dropFailed = (cause: unknown) =>
    Effect.logError("Could not drop a CAD model.", { cause }).pipe(
      Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
    );

  const dropSynced: CadModels["Service"]["dropSynced"] = Effect.fn("CadModels.dropSynced")(
    function* ({ threadId, base }) {
      const syncedBase = base && {
        elementId: base.elementId,
        microversionId: base.microversionId,
      };
      const syncedStoredAt = DateTime.formatIso(yield* DateTime.now);
      yield* update(threadId, (models) =>
        models.synced === null &&
        !models.local &&
        !models.milestone &&
        matchOf(models, base) === "same"
          ? models
          : { ...models, synced: null, syncedBase, syncedStoredAt, ...NOTHING_LOCAL },
      ).pipe(files.withPermit);
      yield* cleanUp;
    },
    Effect.catch(dropFailed),
  );

  const dropBatch = Effect.fn("CadModels.dropBatch")(function* ({
    threadId,
    batchId,
  }: CadBatchInput) {
    yield* Effect.gen(function* () {
      drops.set(batchId, (drops.get(batchId) ?? 0) + 1);
      yield* update(threadId, (models) =>
        models.batch?.batchId === batchId ? { ...models, batch: null } : models,
      );
    }).pipe(files.withPermit);
    yield* cleanUp;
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
        localRevision: null,
        milestoneId: null,
      };
    const models = yield* readThreadModels(recordPath);
    const { local, milestone } = models;
    const synced = matchOf(models, base);
    return {
      onshapePath: synced !== "other" && models.synced ? modelPath(models.synced.modelId) : null,
      synced,
      storedAt: (synced === "same" && models.syncedStoredAt) || null,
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
  }) {
    const isSaved = yield* Effect.gen(function* () {
      if ((yield* readShapes(threadId, base)).onshapePath !== comparedWith) return false;
      // Before a thread's first model there is no folder yet.
      yield* fs.makeDirectory(modelsDir, { recursive: true });
      const { modelId } = source;
      yield* publish(output, modelPath(modelId));
      yield* update(threadId, (models) =>
        source._tag === "local"
          ? { ...models, local: { modelId, draftRevision: source.draftRevision } }
          : { ...models, milestone: { modelId, milestoneId: source.milestoneId } },
      );
      return true;
    }).pipe(files.withPermit);
    yield* cleanUp;
    return isSaved;
  }, Effect.catch(localFailed));

  const dropLocal = Effect.fn("CadModels.dropLocal")(function* (
    threadId: ThreadId,
    kind: LocalSource["_tag"],
  ) {
    yield* update(threadId, (models) => (models[kind] ? { ...models, [kind]: null } : models)).pipe(
      files.withPermit,
    );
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
        const kept = source._tag === "local" ? local : milestone;
        // Built again since, it can hold more or less than whoever asks was told.
        if (kept?.modelId !== modelId) return yield* new CadRequestError({ reason: "no-model" });
        return yield* describe({ modelId, source });
      }
      const model =
        source._tag === "synced" ? synced : batch?.batchId === source.batchId ? batch : null;
      if (model === null) return yield* new CadRequestError({ reason: "no-model" });
      const { modelId, microversionId } = model;
      return yield* describe({ modelId, microversionId, source });
    },
    Effect.catchIf(
      (error) => error._tag !== "CadRequestError",
      (cause) =>
        Effect.logError("Could not read a thread's CAD model.", { cause }).pipe(
          Effect.andThen(new CadRequestError({ reason: "storage-failed" })),
        ),
    ),
  );

  yield* forkParked(cleanUp.pipe(Effect.repeat(Schedule.spaced("1 hour"))));

  return CadModels.of({ read, save, saveLocal, dropLocal, shapesOf, dropSynced, dropBatch });
});

export const layer = Layer.effect(CadModels, make);
