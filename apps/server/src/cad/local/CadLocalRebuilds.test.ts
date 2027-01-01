// oxlint-disable-next-line effecttsgo/node-builtin-import -- model files are addressed by their bytes
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CadAssembly,
  type CadDraft,
  type CadAssemblyStatus,
  type CadPartStudioRef,
  type CadLocalRebuild,
  type CadManifest,
  type CadMilestone,
  type CadMilestoneId,
  CadBatchId,
  CadLocalResult,
  type CadOperation,
  type CadPartLook,
  CadRequestError,
  type CadShapeCheck,
  OnshapeElementId,
  type OnshapeSession,
  OnshapeUserId,
  OnshapeFeature,
  OnshapeFeatureId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../../config.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import agentHole from "../batch/fixtures/agent-hole.json" with { type: "json" };
import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { importParts, type TestTable } from "../../mcp/toolkits/cad/localCopies.testkit.ts";
import { blocks, plateSketch } from "../../mcp/toolkits/cad/plate.testkit.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import { isJsonObject } from "../batch/sameFeatureJson.ts";
import { drawingLooks, looksIn, withPartDetails } from "../models/partLooks.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import { joinParts, readShapeFile } from "../models/joinParts.ts";
import * as CadModels from "../models/CadModels.ts";
import * as CadLocalRebuilds from "./CadLocalRebuilds.ts";
import { context as estimateContext, model as estimateModel } from "./estimateFixture.ts";
import { diffFeatures } from "../mirror/featureList.ts";
import { workerPicture } from "./sizePictures.ts";
import { drawingCoverage } from "./drawingCoverage.ts";
import { bodyEdits, previewBodies } from "./previewBodies.ts";
import { fullEstimate, compareEstimate } from "./estimateFile.ts";
import { featureSources } from "./featureSources.ts";
import { engineIdOf } from "./engineId.ts";
import * as LocalBuilder from "./LocalBuilder.ts";
import { makeOnshapeShape } from "./onshapeShape.testkit.ts";

// The titles name the failures they guard against, from the lane's list: W shows a wrong shape, S says
// something untrue, D touches the draft or Onshape, P harms the computer, U leaves someone stuck.

const decodeFeature = Schema.decodeSync(OnshapeFeature);
const decodeFeatureText = Schema.decodeSync(Schema.fromJsonString(OnshapeFeature));
const bracket = Schema.decodeSync(Schema.Array(OnshapeFeature))(recorded.features);
/** Only its first solid, so it is another part. */
const plate = bracket.slice(0, 4);
const isResult = Schema.is(CadLocalResult);
const [mine, other, empty] = ["mine", "other", "empty"].map((name) => ThreadId.make(name)) as [
  ThreadId,
  ThreadId,
  ThreadId,
];
const named = (name: string) => bracket.find((feature) => feature.name === name)!;
/** Nothing here can build it, because its code is in another document. */
const custom = (featureId: string) =>
  decodeFeature({
    ...named("Base"),
    featureId,
    name: "Someone's feature",
    namespace: "d0123::e4567",
  });
const thickness = (expression: string): CadOperation => {
  const variable = bracket.find(
    (feature) => feature.featureType === "assignVariable" && /thk/.test(feature.name),
  )!;
  const text = JSON.stringify(variable).replace(
    /"expression":"12 mm"/,
    `"expression":"${expression}"`,
  );
  return {
    _tag: "update-feature",
    feature: decodeFeatureText(text),
  };
};
const addLast = (feature: OnshapeFeature, after: OnshapeFeatureId): CadOperation => ({
  _tag: "add-feature",
  feature,
  afterFeatureId: after,
});

/**
 * Builds all it is given, and hangs at "Someone's feature" unless a size is 21 mm. Finds that Onshape's
 * shape differs. But first it crashes once for each word in Onshape's file: before anything was built
 * for "loading", after all of it for "drawn", else in the last feature. It hangs once for "late".
 */
const PUPPET = `
import * as fs from "node:fs";
import * as readline from "node:readline";
const send = (answer) => fs.writeSync(1, JSON.stringify(answer) + "\\n");
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, features, modelPath, onshape, original, prepareOnly, customFeatures } = JSON.parse(line);
  const file = process.argv[1];
  if (fs.existsSync(file + ".drawing")) {
    const { whole, frame } = JSON.parse(fs.readFileSync(file + ".drawing","utf8"));
    const rows = features.map(({featureId})=>({featureId,status:"OK",message:null,parameterId:null}));
    fs.writeFileSync(modelPath,Buffer.from(frame,"base64"));
    send({ type:"built", id, features:rows, stop:null, modelId:"frame", memoryBytes:1, reused:0, namedFaces:[],
      comparison:whole ? {result:"same"} : {result:"differs",how:"changed"},
      ...(original && {partly:{made:[{partId:"one",syncedPartId:"one",name:"Frame"}],features:rows,doubtful:[],missesParts:false}}) });
    continue;
  }
  if (original && !prepareOnly && fs.existsSync(file + ".partial")) {
    const { modelId, drawnVariables, made = [{ partId: "part" }], omittedPartIds } = JSON.parse(fs.readFileSync(file + ".partial", "utf8"));
    fs.writeFileSync(modelPath, modelId);
    send({ type: "built", id, features: [], stop: null, modelId, memoryBytes: 1,
      partly: { made, features: [], doubtful: [], missesParts: true, drawnVariables, omittedPartIds } });
    continue;
  }
  if (modelPath.endsWith(".picture")) {
    fs.writeFileSync(file + ".retained", original?.customFeatures?.[0]?.namespace ?? "none");
  }
  if (prepareOnly === "assembly" && original) {
    fs.writeFileSync(file + ".assembly", original.customFeatures?.[0]?.namespace ?? "none");
  }
  if (onshape?.path && customFeatures?.[0]?.source === "FeatureScript 3000; export const size = 1;") {
    fs.writeFileSync(file + ".writing", customFeatures[0].namespace);
    fs.renameSync(file + ".writing", file + ".module");
    onshape.path = null;
  }
  if (modelPath.endsWith(".picture") && fs.existsSync(file + ".incomplete")) {
    while (!fs.existsSync(file + ".answer")) await new Promise(resolve => setTimeout(resolve, 5));
    send({ type: "built", id, features: [], stop: null, modelId: "incomplete", memoryBytes: 1,
      partly: { made: [{ partId: "part" }], features: [], doubtful: [], missesParts: true } });
    continue;
  }
  if (onshape?.path?.endsWith("/retire.cadm") && fs.existsSync(file + ".pause")) {
    fs.writeFileSync(file + ".strict", "");
    while (!fs.existsSync(file + ".resume")) await new Promise(resolve => setTimeout(resolve, 5));
  }
  const retiring = original?.onshapePath.endsWith("/retire.cadm") && !prepareOnly;
  if (retiring && !fs.existsSync(file + ".old")) {
    fs.writeFileSync(file + ".old", String(process.pid));
    while (!fs.existsSync(file + ".finish")) await new Promise(resolve => setTimeout(resolve, 5));
    send({ type: "built", id, features: [], stop: null, modelId: null, memoryBytes: 2 ** 31 });
    continue;
  }
  if (fs.existsSync(file + ".old")) {
    if (prepareOnly) {
      const old = Number(fs.readFileSync(file + ".old"));
      try { process.kill(old, 0); } catch (error) {
        if (error.code === "ESRCH") fs.writeFileSync(file + ".gone", "");
      }
      fs.writeFileSync(file + ".priming", String(process.pid));
      // No time left for optional features. Only foreground demand can release this gate.
      while (!prepareOnly.whileExists || fs.existsSync(prepareOnly.whileExists))
        await new Promise(resolve => setTimeout(resolve, 5));
      send({ type: "built", id, features: [], stop: null, modelId: null, memoryBytes: 1 });
      continue;
    }
    fs.appendFileSync(file + ".next", process.pid + " ");
  }
  if (prepareOnly === "assembly" && original?.onshapePath.endsWith("/pending.cadm")) {
    fs.writeFileSync(process.argv[1] + ".stuck", "");
    while (true);
  }
  if (original) fs.appendFileSync(original.onshapePath + ".parts", prepareOnly ? "w" : "d");
  if (original && fs.existsSync(file + ".failPick")) process.exit(3);
  if (prepareOnly) fs.writeFileSync(original.onshapePath + ".prepared", "");
  const onshapePath = onshape && onshape.path;
  if (onshapePath !== null) fs.appendFileSync(onshapePath + ".asked", "x");
  const [crash, ...later] = onshapePath === null ? [] : fs.readFileSync(onshapePath, "utf8").split(" ").filter(Boolean);
  if (crash !== undefined) fs.writeFileSync(onshapePath, later.join(" "));
  if (crash === "loading") process.exit(3);
  if (crash === "late") while (true);
  const isCured = JSON.stringify(features).includes('"21 mm"');
  for (const { featureId, name } of features) {
    send({ type: "feature", id, featureId });
    if (name === "Someone's feature" && !isCured) {
      fs.writeFileSync(process.argv[1] + ".stuck", "");
      while (true);
    }
  }
  if (crash !== undefined) {
    if (crash === "drawn") send({ type: "drawing", id });
    process.exit(3);
  }
  fs.writeFileSync(modelPath, "shape");
  const built = features.map(({ featureId }) => ({ featureId, status: "OK", message: null, parameterId: null }));
  send({ type: "built", id, features: built, stop: null, reused: 0, modelId: "shape", namedFaces: [], comparison: onshape === null ? { result: "not-compared" } : onshapePath === null ? { result: "same" } : { result: "differs", how: "it does" }, memoryBytes: 1 });
}
`;

const startWorld = Effect.fn("startWorld")(function* (
  parts: ReadonlyArray<readonly [ThreadId, ReadonlyArray<OnshapeFeature>]> = [[mine, bracket]],
  {
    puppet = false,
    bridge,
    loadFeatureStudios,
    atEnd = false,
    brokenState = false,
    commitGate,
    variableTables = [],
    robot = false,
    estimate,
  }: {
    readonly puppet?: boolean;
    readonly loadFeatureStudios?: boolean;
    readonly bridge?: OnshapeBridge.OnshapeBridge["Service"];
    readonly atEnd?: boolean;
    readonly brokenState?: boolean;
    readonly commitGate?: {
      readonly release: Deferred.Deferred<void>;
      readonly consumed: Deferred.Deferred<void>;
    };
    readonly variableTables?: ReadonlyArray<TestTable>;
    readonly robot?: boolean;
    readonly estimate?: CadLocalRebuilds.Estimate;
  } = {},
) {
  const copies = yield* importParts(new Map(parts), variableTables);
  const callsAtStart = copies.calls.length;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cad-rebuilds-" });
  const worker = path.join(folder, "worker.mjs");
  yield* fs.writeFileString(worker, PUPPET);

  /** What each thread's local model is, as its bytes. */
  let beforeSend: Effect.Success<
    ReturnType<CadModels.CadModels["Service"]["shapesOf"]>
  >["beforeSend"];
  const saved = new Map<
    ThreadId,
    { readonly revision: number; readonly modelId: string; readonly bytes: string }
  >();
  const savedMilestones = new Map<
    ThreadId,
    { readonly milestoneId: CadMilestoneId; readonly modelId: string; readonly bytes: string }
  >();
  const saidOfDraft = new Map<ThreadId, unknown>();
  const kept = new Map<
    CadMilestoneId,
    {
      readonly madeOf: string;
      readonly result: unknown;
      readonly shape: { milestoneId: CadMilestoneId; modelId: string; bytes: string };
    }
  >();
  const milestoneSaves: Array<CadMilestoneId> = [];
  let beforeSave: Effect.Effect<void> = Effect.void;
  let beforeDrop: Effect.Effect<void> = Effect.void;
  let afterRead: Effect.Effect<void> = Effect.void;
  let beforeMilestone: Effect.Effect<void> = Effect.void;
  let afterMilestone: Effect.Effect<void> = Effect.void;
  let afterSave: Effect.Effect<void> = Effect.void;
  let afterKept: Effect.Effect<void> = Effect.void;
  let featureStatuses: CadManifest["featureStatuses"] = {};
  const asBuiltHere = yield* makeOnshapeShape(copies.mirror);
  /** Unless told otherwise, Onshape builds each part as this computer does. The puppet has no engine. */
  let onshape: string | null | undefined = puppet ? null : undefined;
  let synced: CadModels.SyncedMatch = "same";
  let referencePending = false;
  let text: { readonly path: string; readonly content: string } | null = null;
  const stateDir = path.join(folder, "state");
  // Two real part copies share one table. Stand in for assembly reads and
  // the merge receipt, leaving the worker, subscription and verdict live.
  let base: CadPartStudioRef | undefined;
  const neighbour = OnshapeElementId.make("1".padStart(24, "0"));
  let sent: CadPartStudioRef | undefined;
  let side: string | null = "side";
  let original: CadAssembly | undefined;
  let pictures = 0;
  const unused = () => Effect.die("Only assembly reads and drawing are expected");
  let beforePicture: Effect.Effect<void> = Effect.void;
  let beforeNeighbours: Effect.Effect<void> = Effect.void;
  const robotLayer = robot
    ? Layer.merge(
        Layer.succeed(CadAssemblies.CadAssemblies)({
          preload: unused,
          open: unused,
          sync: unused,
          cancel: unused,
          studioFor: unused,
          learnTabVersions: unused,
          drawWith: unused,
          shapeOf: unused,
          loadShape: unused,
          expectShape: unused,
          holdDrawing: () => null,
          keepSentDrawing: unused,
          readDraftDrawing: unused,
          drawDraft: unused,
          readThumbnail: unused,
          readModel: unused,
          status: () =>
            Stream.succeed<CadAssemblyStatus | null>(
              original
                ? {
                    url: "",
                    name: original.name,
                    ref: original.ref,
                    revision: sent ? 2 : 1,
                    syncedAt: "",
                    isLoading: referencePending && side !== null,
                    shapes: [referencePending ? "waiting" : "ready", side ? "ready" : "waiting"],
                    robot: null,
                    isDrawingBroken: false,
                    stoppedBy: null,
                  }
                : null,
            ).pipe(
              Stream.tap(() => beforeNeighbours),
              Stream.concat(Stream.never),
            ),
          read: () =>
            Effect.gen(function* () {
              if (!original) return yield* new CadRequestError({ reason: "no-assembly" });
              const own = referencePending ? null : saved.get(other)!.modelId;
              return {
                assembly: original,
                revision: sent ? 2 : 1,
                readyShapes: [own, side],
                ...(own && side && { original: { robot: "original", shapes: [own, side] } }),
              };
            }),
          readFrom: () =>
            Effect.sync(() =>
              original && sent
                ? {
                    ref: { ...original.ref, microversionId: sent.microversionId },
                    revision: 2,
                    askedAt: "",
                    tabs: new Map(),
                  }
                : null,
            ),
        }),
        Layer.succeed(CadModels.CadShapes)({
          saveShape: unused,
          keepShape: unused,
          pinShape: unused,
          readAssembly: unused,
          dropAssembly: unused,
          holdDraft: () => ({ release: () => {}, restore: unused() }),
          saveAssembly: () =>
            Effect.map(beforePicture, () => ({
              modelId: "picture " + ++pictures,
              missing: [],
              own: {},
            })),
        }),
      )
    : Layer.empty;
  if (brokenState) {
    yield* fs.makeDirectory(path.join(stateDir, "userdata"), { recursive: true });
    yield* fs.writeFileString(path.join(stateDir, "userdata", "cad"), "in the way");
  }
  const options = {
    ...LocalBuilder.DEFAULT_OPTIONS,
    ...(loadFeatureStudios && { loadFeatureStudios }),
    ...(puppet ? { worker, stepTimeout: "1 second" as const } : {}),
  };
  const withManifest = (draft: CadDraft) => {
    // isCurrentSize checks the saved manifest by identity before rereading the draft.
    if (!draft.manifest || (!atEnd && !Object.keys(featureStatuses).length)) return draft;
    return {
      ...draft,
      manifest: {
        ...draft.manifest,
        featureStatuses,
        ...(atEnd && { isRolledToEnd: true as const }),
      },
    };
  };
  const context = yield* Layer.build(
    CadLocalRebuilds.layerWith(options, estimate).pipe(
      Layer.provide(robotLayer),
      Layer.provide(bridge ? Layer.succeed(OnshapeBridge.OnshapeBridge)(bridge) : Layer.empty),
      Layer.provide(
        Layer.succeed(CadMirror.CadMirror)({
          ...copies.mirror,
          sizesBeforeSend: (threadId, revision) =>
            sent && base && threadId === mine
              ? {
                  base,
                  drawingTarget: sent,
                  after: revision,
                  before: null,
                  carried: false,
                  originals: [],
                }
              : copies.mirror.sizesBeforeSend(threadId, revision),
          readDraft: (input) => copies.mirror.readDraft(input).pipe(Effect.map(withManifest)),
          committedEdits: (input) => {
            const edits = copies.mirror
              .committedEdits(input)
              .pipe(Stream.map(({ draft, sizes }) => ({ draft: withManifest(draft), sizes })));
            return commitGate
              ? edits.pipe(
                  Stream.take(1),
                  Stream.tap(() => Deferred.await(commitGate.release)),
                  Stream.onEnd(Deferred.succeed(commitGate.consumed, undefined)),
                )
              : edits;
          },
          committedSizes: (input) =>
            copies.mirror
              .committedSizes(input)
              .pipe(Stream.map(({ draft, before }) => ({ draft: withManifest(draft), before }))),
          sketchText: () => Effect.sync(() => text && text.path),
          whileRestorable: (input, save) =>
            Effect.suspend(() => beforeMilestone).pipe(
              Effect.andThen(copies.mirror.whileRestorable(input, save)),
              Effect.tap(() => Effect.suspend(() => afterMilestone)),
            ),
        }),
      ),
      Layer.provide(
        Layer.succeed(CadModels.CadModels)({
          read: () => Effect.fail(new CadRequestError({ reason: "no-model" })),
          save: () => Effect.die("A local rebuild is never saved as Onshape's."),
          keepPreview: () => Effect.die("unused"),
          syncedCopies: () => Effect.succeed([]),
          adoptSynced: () => Effect.die("unused"),
          noteFaceMakers: () => Effect.die("unused"),
          lookBatch: () => Effect.die("unused"),
          dropBatch: () => Effect.void,
          dropSynced: () => Effect.void,
          shapesOf: (threadId) =>
            Effect.suspend(() =>
              onshape === undefined
                ? asBuiltHere(threadId, text && text.content)
                : Effect.succeed(onshape),
            ).pipe(
              Effect.map((onshapePath) => ({
                onshapePath,
                ...(onshapePath &&
                  /^[a-f0-9]{64}\.cadm$/.test(path.basename(onshapePath)) && {
                    shapeModelId: path.basename(onshapePath, ".cadm"),
                  }),
                ...(threadId === mine && beforeSend && { beforeSend }),
                ...(robot &&
                  onshapePath &&
                  saved.has(other) && { shapeModelId: saved.get(other)!.modelId }),
                synced,
                ...(referencePending && { referencePending: true as const }),
                storedAt: null,
                partsWithoutShape: 0,
                localRevision: saved.get(threadId)?.revision ?? null,
                milestoneId: savedMilestones.get(threadId)?.milestoneId ?? null,
              })),
              Effect.tap(() => afterRead),
            ),
          keptMilestone: (threadId, milestoneId, madeOf) =>
            Effect.sync(() => {
              const found = kept.get(milestoneId);
              if (!found || (madeOf !== null && found.madeOf !== madeOf)) return null;
              savedMilestones.set(threadId, found.shape);
              return { modelId: found.shape.modelId, result: found.result };
            }).pipe(Effect.tap((found) => (found === null ? Effect.void : afterKept))),
          noteDraftShape: () => Effect.void,
          keptChanges: Stream.empty,
          keptMilestones: () => Effect.sync(() => new Set(kept.keys())),
          dropLocal: (threadId, of) =>
            Effect.andThen(
              beforeDrop,
              Effect.sync(() => {
                if (of._tag === "local") saved.delete(threadId);
                else {
                  savedMilestones.delete(threadId);
                  kept.delete(of.milestoneId);
                }
              }),
            ),
          saveLocal: ({ threadId, source, modelPath, keep }) =>
            Effect.suspend(() => beforeSave).pipe(
              Effect.andThen(fs.readFile(modelPath)),
              Effect.tap((bytes) =>
                Effect.gen(function* () {
                  if (source._tag !== "local" || !/^[0-9a-f]{64}$/.test(source.modelId)) return;
                  const dir = path.join(stateDir, "userdata", "cad-models");
                  yield* fs.makeDirectory(dir, { recursive: true });
                  yield* fs.writeFile(path.join(dir, source.modelId + ".cadm"), bytes);
                }),
              ),
              Effect.orDie,
              Effect.map((bytes) => {
                const content = Buffer.from(bytes).toString("base64");
                if (source._tag === "local") {
                  saidOfDraft.set(threadId, keep?.result);
                  saved.set(threadId, {
                    revision: source.draftRevision,
                    modelId: source.modelId,
                    bytes: content,
                  });
                } else {
                  const { milestoneId, modelId } = source;
                  const shape = { milestoneId, modelId, bytes: content };
                  milestoneSaves.push(milestoneId);
                  savedMilestones.set(threadId, shape);
                  if (keep) kept.set(milestoneId, { ...keep, shape });
                }
                return true;
              }),
              Effect.tap(() => afterSave),
            ),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(stateDir, stateDir)),
    ),
  );
  const rebuilds = Context.get(context, CadLocalRebuilds.CadLocalRebuilds);
  const edit = copies.editAsUser;
  return {
    ...copies,
    beforeSend: (input: NonNullable<typeof beforeSend>) => {
      beforeSend = input;
    },
    showStudio: (source: CadPartStudioRef) => {
      base = source;
    },
    showRobot: (source: CadPartStudioRef, partId: string) => {
      base = source;
      original = {
        formatVersion: 1,
        name: "Pair",
        ref: { ...base, elementId: OnshapeElementId.make("e".repeat(24)) },
        sources: [base.elementId, neighbour].map((elementId) => ({
          documentId: source.documentId,
          microversionId: source.microversionId,
          elementId,
          versionId: null,
          configuration: "default",
        })),
        pieces: ["Plate", "Side"].map((name, source) => ({
          path: [name],
          name,
          kind: "part",
          state: "shown",
          isHidden: false,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, source, 0, 0, 1],
          shape: { source, partId },
        })),
        mates: {
          features: [],
          patterns: [],
          fixed: [],
          notKnown: { owners: [], fixed: [], unread: 0 },
        },
      };
    },
    checked: (target: CadPartStudioRef, neighbourModel: string | null, stale: boolean) => {
      sent = target;
      if (!original) return;
      side = neighbourModel;
      original = {
        ...original,
        ref: { ...original.ref, microversionId: target.microversionId },
        sources: original.sources.map((source, index) => ({
          ...source,
          microversionId: stale && index === 1 ? source.microversionId : target.microversionId,
        })),
      };
    },
    pictures: () => pictures,
    beforePicture: (effect: Effect.Effect<void>) => {
      beforePicture = effect;
    },
    beforeNeighbours: (effect: Effect.Effect<void>) => {
      beforeNeighbours = effect;
    },
    retireWorker: () => {
      options.replaceAtBytes = 1;
    },
    worker,
    rebuilds,
    edit,
    saved,
    savedMilestones,
    /** Shapes that stay when another milestone is built. */
    kept,
    /** What the draft's own shape was stored with. */
    saidOfDraft,
    /** One for each time a milestone was built and its shape stored. */
    milestoneSaves,
    /** As a sync does. */
    dropMilestones: () => {
      savedMilestones.clear();
      kept.clear();
    },
    /** Keeps the draft as it is now. */
    keep: (name: string) =>
      Effect.gen(function* () {
        const { revision } = yield* copies.mirror.readDraft({ threadId: mine });
        return yield* copies.mirror.saveMilestone({ threadId: mine, revision, name }, "user");
      }),
    rebuildMilestone: ({ milestoneId }: CadMilestone) =>
      rebuilds
        .rebuildMilestone({ threadId: mine, milestoneId })
        .pipe(Effect.tap((result) => Effect.sync(() => assert.isTrue(isResult(result))))),
    rebuild: (threadId = mine) =>
      rebuilds
        .rebuild({ threadId })
        .pipe(Effect.tap((result) => Effect.sync(() => assert.isTrue(isResult(result))))),
    /** From now on Onshape's own shape is the one last built for this thread. */
    onshapeHas: Effect.fn("onshapeHas")(function* (threadId: ThreadId) {
      // Named after its content, as the real ones are.
      const file = path.join(folder, `onshape-${threadId}.cadm`);
      onshape = file;
      yield* fs.writeFile(file, Buffer.from(saved.get(threadId)!.bytes, "base64"));
    }),
    /** Gives Onshape a model file with this in it, and says where it is. */
    onshapeHasText: Effect.fn("onshapeHasText")(function* (text: string, modelId?: string) {
      const file = modelId
        ? path.join(stateDir, "userdata", "cad-models", modelId + ".cadm")
        : path.join(folder, "onshape-text.cadm");
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      onshape = file;
      yield* fs.writeFileString(file, text);
      return file;
    }),
    /** Listen before asking the worker, so even its first write is seen. */
    watchForFile: Effect.fnUntraced(function* (suffix: string) {
      const watching = yield* Deferred.make<void>();
      const stuck = yield* fs
        .watch(folder, { onReady: () => Deferred.doneUnsafe(watching, Effect.void) })
        .pipe(
          Stream.filter((event) => event.path.endsWith(suffix)),
          Stream.runHead,
          Effect.forkScoped,
        );
      yield* Deferred.await(watching);
      return Fiber.join(stuck);
    }),
    /** How often the puppet was asked to compare with this file. */
    timesCompared: (file: string) =>
      fs.readFileString(`${file}.asked`).pipe(Effect.map((asked) => asked.length)),
    /** From now on Onshape says that this feature failed there, for any thread. */
    onshapeFailsAt: (featureId: OnshapeFeatureId) => {
      featureStatuses = { [featureId]: "ERROR" };
    },
    /** From now on Onshape has nothing to draw, for any thread. */
    onshapeHasNone: () => {
      onshape = null;
    },
    /** Whether the stored shape is of another Part Studio than the copy. */
    onshapeIsOfAnother: (isOther: boolean) => {
      synced = isOther ? "other" : "same";
    },
    waitForReference: (waiting: boolean) => {
      synced = waiting ? "other" : "same";
      referencePending = waiting;
    },
    afterShapesRead: (effect: Effect.Effect<void>) => {
      afterRead = effect;
    },
    /** Runs after each model is stored. */
    afterSave: (effect: Effect.Effect<void>) => {
      afterSave = effect;
    },
    /** Runs after a kept shape was found, and before anyone is told. */
    afterKept: (effect: Effect.Effect<void>) => {
      afterKept = effect;
    },
    /** Run right before and after a milestone's shape is stored, where a sync or an import can. */
    aroundMilestone: (before: Effect.Effect<void>, after: Effect.Effect<void>) => {
      [beforeMilestone, afterMilestone] = [before, after];
    },
    /** Runs before each model is stored. */
    beforeDrop: (effect: Effect.Effect<void>) => {
      beforeDrop = effect;
    },
    beforeSave: (effect: Effect.Effect<void>) => {
      beforeSave = effect;
    },
    stateDir,
    /** From now on there is this text of what sketches refer to. */
    haveText: Effect.fn("haveText")(function* (content: string) {
      text = { path: path.join(folder, "text.json"), content };
      yield* fs.writeFileString(text.path, content);
    }),
    until: (threadId: ThreadId, isSo: (state: CadLocalRebuild) => boolean) =>
      rebuilds
        .watch({ threadId })
        .pipe(
          Stream.filter(isSo),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("30 seconds"),
        ),
    onshapeCalls: () => copies.calls.length - callsAtStart,
  };
});
const run = <A, E>(test: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  test.pipe(Effect.scoped, Effect.provide(NodeServices.layer));
const changesOf = ({ leftOut }: CadLocalResult) =>
  leftOut.map(({ name, change }) => `${change} ${name}`);

const namespace = `e${"2".repeat(24)}::m${"3".repeat(24)}`;
const heel = decodeFeature({ ...custom("heel"), name: "Heel", namespace });
const signedIn = {
  _tag: "signed-in",
  accountId: OnshapeUserId.make("4".padStart(24, "0")),
  name: "Someone",
} as const;
const studio = {
  status: 200,
  headers: {},
  body: {
    contents: "FeatureScript 3000; export const size = 1;",
    sourceMicroversion: "3".padStart(24, "0"),
  },
};

it.live("loads custom code only after the picture and refreshes the worker without an edit", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const asked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let reads = 0;
      const world = yield* startWorld([[mine, [heel]]], {
        puppet: true,
        loadFeatureStudios: true,
        bridge: {
          session: Stream.succeed(signedIn),
          call: (call) =>
            Effect.gen(function* () {
              assert.include(call.path, "/featurestudios/");
              reads++;
              yield* Deferred.succeed(asked, undefined);
              yield* Deferred.await(release);
              return studio;
            }),
        },
      });
      yield* world.until(mine, (state) => !!state.result);
      assert.strictEqual(reads, 0);
      const seen = yield* world.watchForFile(".module");
      const file = yield* world.onshapeHasText("");
      yield* world.rebuilds.watch({ threadId: mine }).pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(asked);
      yield* world.rebuild();
      assert.strictEqual(yield* world.timesCompared(file), 1);
      yield* Deferred.succeed(release, undefined);
      yield* seen;
      assert.strictEqual(yield* fs.readFileString(world.worker + ".module"), namespace);
      yield* world.rebuild();
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      const prepare = (accountId: OnshapeUserId) =>
        world.rebuilds.preparePart({
          accountId,
          threadId: mine,
          source: draft.manifest!.source,
          features: draft.baseFeatures,
          featureStatuses: draft.manifest!.featureStatuses,
          variableTables: draft.variableTables,
          text: null,
          prime: false,
          shape: Effect.succeed("assembly"),
        });
      yield* world.onshapeHasText("", "assembly");
      yield* prepare(signedIn.accountId);
      assert.strictEqual(yield* fs.readFileString(world.worker + ".assembly"), namespace);
      yield* prepare(OnshapeUserId.make("b".repeat(24)));
      assert.strictEqual(yield* fs.readFileString(world.worker + ".assembly"), "none");
      assert.strictEqual(reads, 1);
    }),
  ),
);

it.live("recovers an open panel after sign-in and a temporary studio failure", () =>
  run(
    Effect.gen(function* () {
      const session = yield* SubscriptionRef.make<OnshapeSession>({ _tag: "signed-out" });
      let reads = 0;
      const world = yield* startWorld([[mine, [heel]]], {
        puppet: true,
        loadFeatureStudios: true,
        bridge: {
          session: SubscriptionRef.changes(session),
          call: () => Effect.sync(() => (++reads === 1 ? { status: 503, headers: {} } : studio)),
        },
      });
      yield* world.onshapeHasText("");
      const seen = yield* world.watchForFile(".module");
      yield* world.rebuilds.watch({ threadId: mine }).pipe(Stream.runDrain, Effect.forkScoped);
      yield* world.until(mine, (state) => !!state.result);
      assert.strictEqual(reads, 0);
      yield* SubscriptionRef.set(session, signedIn);
      yield* seen.pipe(Effect.timeout("8 seconds"));
      assert.strictEqual(reads, 2);
    }),
  ),
);

// A custom feature makes a body and paints a face of its neighbour. Only the body query
// distinguishes them. A missing answer or a later unsupported operation must replay everything.
const bodySources = ["tool", "spent"].map((id) => ({ ...custom(id), name: id }));
const bodyPick = (parameterId: string, text: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString: `query=${text};` }],
});
const madeBy = (id: string) => `qCreatedBy(makeId("${id}"), EntityType.BODY)`;
const solids = `qBodyType(qUnion([${madeBy("tool")}, ${madeBy("tool")}, ${madeBy("spent")}]), BodyType.SOLID)`;
const mirrorOf = (pick: string, plane = 'qCreatedBy(makeId("Right"), EntityType.FACE)') =>
  decodeFeature({
    btType: "BTMFeature-134",
    featureId: "copy",
    featureType: "mirror",
    name: "Mirror",
    parameters: [
      {
        btType: "BTMParameterEnum-145",
        parameterId: "patternType",
        enumName: "MirrorType",
        value: "PART",
      },
      {
        btType: "BTMParameterEnum-145",
        parameterId: "operationType",
        enumName: "NewBodyOperationType",
        value: "NEW",
      },
      bodyPick("entities", pick),
      bodyPick("mirrorPlane", plane),
    ],
  });
const reflect = mirrorOf(solids);
const removeBodies = (text: string) =>
  decodeFeature({
    btType: "BTMFeature-134",
    featureId: "remove",
    featureType: "deleteBodies",
    name: "Delete",
    parameters: [bodyPick("entities", text)],
  });
/** As deletePart writes it: the solid of the import that is nearest to a point, in millimeters. */
const pickedDeletion = (x: number) =>
  decodeFeature({
    ...removeBodies(
      `qClosestTo(qBodyType(qCreatedBy(makeId("tool"), EntityType.BODY), BodyType.SOLID), vector(${x.toFixed(5)}, 0.00000, 0.00000) * millimeter)`,
    ),
    featureId: "deletePart1",
  });
const exampleBodies = (createdBy?: Readonly<Record<string, readonly string[]>>) =>
  writeModelFile(
    ["one", "two"].map((id, i) => ({
      id,
      name: "Plate " + id,
      faces: [{ id: id + "F", color: [24, 48, 72, 255] as const }],
      positions: [1 + i, 0, 0, 1 + i, 1, 0, 1 + i, 0, 2],
      normals: [1, 0, 0, 1, 0, 0, 1, 0, 0],
      indices: [0, 1, 2],
      faceVertexEnds: [3],
      faceEnds: [3],
    })),
    new Map(),
    {
      partColors: {},
      solidParts: { one: true, two: true },
      faceFeatureIds: { twoF: [OnshapeFeatureId.make("tool")] },
      ...(createdBy && { bodyQueries: { solids: ["one", "two"], createdBy } }),
    },
  );

const nestedBodies = () => {
  const tool = custom("tool");
  const both = readShapeFile(
    withPartDetails(exampleBodies(), (part) => ({
      ...part,
      faceFeatureIds: [[tool.featureId]],
      ...(part.partId === "two" && {
        transform: [1, 0, 0, 0, 0, 0.4, 0, 0, 0, 0, 0.4, 0, 1, 0.35, 0.8, 1] as const,
      }),
    })),
  );
  const alone = (i: number) => joinParts([{ from: both, part: both.header.parts[i]! }])!;
  const [block] = looksIn(readShapeFile(alone(1)).header, [tool.featureId]);
  const draft = {
    baseFeatures: [tool],
    workingFeatures: [tool],
    partLooks: [{ ...block!, name: "Core" }],
  };
  const frame = alone(0);
  return { tool, both, alone, draft, frame };
};

it("does not move a missing block's name to the enclosing frame", () => {
  const { both, alone, draft, frame } = nestedBodies();
  const result = drawingLooks(frame, draft, both.header);
  assert.deepEqual(result.appliedLooks, []);
  assert.strictEqual(result.file, frame);
  assert.deepEqual(drawingLooks(alone(1), draft, both.header).appliedLooks, [0]);
});

it("does not follow a sibling into the saved box or guess between unnumbered bodies", () => {
  const { draft, both, frame, alone } = nestedBodies();
  const moved = withPartDetails(alone(1), (p) => ({ ...p, partId: "rebuilt" }));
  assert.deepEqual(
    drawingLooks(moved, draft, both.header, [{ partId: "rebuilt", syncedPartId: "one" }])
      .appliedLooks,
    [],
  );
  const coincident = withPartDetails(
    joinParts(both.header.parts.map((part) => ({ from: both, part })))!,
    (p) =>
      p.partId === "two"
        ? { ...p, transform: [1, 0, 0, 0, 0, 0.4, 0, 0, 0, 0, 0.4, 0, 1, 0.3, 0.6, 1] }
        : p,
  );
  assert.deepEqual(drawingLooks(frame, draft, readShapeFile(coincident).header).appliedLooks, []);
});

// The saved look came from the block alone. A later edit instead
// leaves its larger sibling, whose box still contains the block.
it.live.each(["whole", "partial", "estimate"])(
  "keeps a lost block's name off its frame in the %s drawing",
  (mode) =>
    run(
      Effect.gen(function* () {
        const { tool, both, draft, frame } = nestedBodies();
        const world = yield* startWorld([[mine, [tool]]], {
          puppet: true,
          atEnd: true,
          robot: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          estimate: () => Effect.succeed({ file: frame, boxes: new Map() }),
        });
        const fs = yield* FileSystem.FileSystem;
        const synced = joinParts(both.header.parts.map((part) => ({ from: both, part })))!;
        yield* fs.writeFile(
          yield* world.onshapeHasText(
            "",
            NodeCrypto.createHash("sha256").update(synced).digest("hex"),
          ),
          synced,
        );
        yield* fs.writeFileString(
          world.worker + ".drawing",
          JSON.stringify({ whole: mode === "whole", frame: Buffer.from(frame).toString("base64") }),
        );
        const input = { threadId: mine };
        const initial = yield* world.mirror.readDraft(input);
        world.showStudio(initial.manifest!.source);
        yield* world.mirror.updateDraft(
          { ...input, revision: initial.revision, operations: [], partLooks: draft.partLooks },
          "user",
        );
        if (mode === "estimate") {
          const status = yield* SubscriptionRef.make<CadLocalRebuild>({
            rebuilding: null,
            result: null,
          });
          const ready = yield* Deferred.make<void>();
          const seen = yield* Deferred.make<CadLocalRebuild>();
          const files: Uint8Array[] = [];
          yield* world.rebuilds
            .withEstimates(input, SubscriptionRef.changes(status), (bytes) => {
              files.push(bytes);
              return Effect.succeed({
                modelId: "estimate",
                relativeUrl: "/temp",
                release: () => {},
              });
            })
            .pipe(
              Stream.runForEach((s) =>
                s.estimate ? Deferred.succeed(seen, s) : Deferred.succeed(ready, undefined),
              ),
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"));
          yield* setValues(world, { thk: "15 mm" });
          const { revision } = yield* world.mirror.readDraft(input);
          yield* SubscriptionRef.set(status, { rebuilding: revision, result: null });
          const state = yield* Deferred.await(seen).pipe(Effect.timeout("10 seconds"));
          assert.isFalse(state.estimate?.coverage?.looks?.[0]?.drawn);
          assert.strictEqual(readShapeFile(files[0]!).header.parts[0]!.name, "Plate one");
          return;
        }
        yield* setValues(world, { thk: "15 mm" });
        const result = yield* world.rebuild();
        if (mode === "whole") assert.isNotNull(result.modelId);
        else assert.strictEqual(result.partly?.made[0]?.syncedPartId, "one");
        assert.isFalse(result.coverage?.looks?.[0]?.drawn);
        assert.strictEqual(
          readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts[0]!.name,
          "Plate one",
        );
      }),
    ),
);

it("only follows an unambiguous replacement for a saved name", () => {
  const tool = custom("tool");
  const synced = readShapeFile(exampleBodies()).header;
  const [look] = looksIn(synced, [tool.featureId]);
  const draft = {
    baseFeatures: [tool],
    workingFeatures: [tool],
    partLooks: [{ ...look!, name: "Outer" }],
  };
  const file = withPartDetails(exampleBodies(), (p) => ({
    ...p,
    partId: "new-" + p.partId,
    faceFeatureIds: [[]],
  }));
  const replacement = { partId: "new-two", syncedPartId: "two" };
  const result = drawingLooks(file, draft, synced, [replacement]);
  assert.deepEqual(
    readShapeFile(result.file).header.parts.map((p) => p.name),
    ["Plate one", "Outer"],
  );
  assert.deepEqual(result.appliedLooks, [0]);
  const ambiguous = drawingLooks(file, draft, synced, [
    replacement,
    { partId: "new-one", syncedPartId: "two" },
  ]);
  assert.deepEqual(ambiguous.appliedLooks, []);
  assert.strictEqual(ambiguous.file, file);
});

it.live(
  "keeps body deletions and reports just the missing look when identical parts are renamed",
  () =>
    run(
      Effect.gen(function* () {
        const tool = custom("tool");
        const world = yield* startWorld([[mine, [tool]]], { atEnd: true });
        const fs = yield* FileSystem.FileSystem;
        const bytes = withPartDetails(exampleBodies({ tool: ["one", "two"] }), (part) => ({
          ...part,
          name: "Plate",
          faceFeatureIds: [[tool.featureId]],
        }));
        yield* fs.writeFile(yield* world.onshapeHasText(""), bytes);
        const [first, second] = looksIn(readShapeFile(bytes).header, [tool.featureId]);
        const set = Effect.fnUntraced(function* (partLooks: readonly CadPartLook[]) {
          const { revision } = yield* world.mirror.readDraft({ threadId: mine });
          yield* world.mirror.updateDraft(
            { threadId: mine, revision, operations: [], partLooks },
            "user",
          );
          return yield* world.rebuild();
        });
        const parts = () =>
          readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts;
        const name = { ...second!, name: "Outer" };
        const renamed = yield* set([name]);
        assert.isDefined(renamed.partly);
        assert.deepEqual(
          parts().map((p) => p.name),
          ["Plate", "Outer"],
        );
        const remove = pickedDeletion(-3000);
        yield* world.edit(mine, [addLast(remove, tool.featureId)]);
        const changed = yield* set([
          { ...first!, name: "Gone" },
          { ...name, color: [3, 4, 5] },
        ]);
        assert.deepEqual(
          parts().map((p) => [p.partId, p.name, p.color]),
          [["two", "Outer", [3, 4, 5, 255]]],
        );
        assert.isTrue(changed.coverage?.features[0]?.drawn);
        assert.deepEqual(
          changed.coverage?.looks?.filter((l) => !l.drawn).map((l) => l.name),
          ["Gone"],
        );
        const before = yield* world.mirror.readDraft({ threadId: mine });
        const prior = workerPicture(undefined, before, "base", changed, () => false);
        const undone = yield* set([]);
        const now = yield* world.mirror.readDraft({ threadId: mine });
        const { partly: _partly, ...missing } = undone;
        const held = workerPicture(prior, now, "base", missing, () => false)?.kept?.coverage;
        assert.deepEqual(
          held?.looks?.map((l) => [l.name, l.removed]),
          [["Outer", true]],
        );
        assert.isTrue(held?.features[0]?.drawn);
        const plain = workerPicture(undefined, now, "base", undone, () => false);
        const extra = custom("extra");
        const retainedDeletion = (workingFeatures: OnshapeFeature[]) => {
          const revision = now.revision + 1;
          const draft = {
            ...now,
            revision,
            workingFeatures,
            operations: diffFeatures(now.baseFeatures, workingFeatures),
          };
          return workerPicture(
            plain,
            draft,
            "base",
            { ...missing, draftRevision: revision },
            () => false,
          )?.kept?.coverage.features.find((f) => f.featureId === remove.featureId);
        };
        const unaffected = retainedDeletion([tool, remove, extra]);
        assert.isTrue(unaffected?.drawn);
        assert.isUndefined(unaffected?.unchecked);
        assert.isTrue(retainedDeletion([tool, extra, remove])?.unchecked);
        const resized = {
          ...before,
          revision: now.revision,
          variableChanges: [{ elementId: SIZES, name: "thk", expression: "12 mm" }],
        };
        const kept = workerPicture(prior, resized, "base", missing, () => false)?.kept?.coverage;
        assert.isTrue(kept?.features[0]?.unchecked);
        assert.deepEqual(
          kept?.looks?.map((l) => l.drawn),
          [false, true],
        );
        assert.deepEqual(
          parts().map((p) => p.name),
          ["Plate"],
        );
        assert.isTrue(undone.coverage?.features[0]?.drawn);
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

const otherSolids = `qSubtraction(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), ${madeBy("fixed")})`;
const reverseSolids = [
  mirrorOf(otherSolids),
  removeBodies(`qSubtraction(${otherSolids}, ${madeBy("copy")})`),
];

const resolved = (f: OnshapeFeature, ...ids: string[]) =>
  decodeFeature({
    ...f,
    parameters: Array.isArray(f.parameters)
      ? f.parameters.map((p) =>
          isJsonObject(p) && p.parameterId === "entities" && Array.isArray(p.queries)
            ? {
                ...p,
                queries: p.queries.map((q) =>
                  isJsonObject(q) ? { ...q, deterministicIds: ids } : q,
                ),
              }
            : p,
        )
      : [],
  });

it.live.each([
  "undo",
  "suppress",
  "suppress lug",
  "suppress deletion",
  "suppress mirror",
  "suppress and delete",
  "suppress addition",
  "lug",
  "tangent",
  "partial",
  "alias",
  "later",
  "conflict",
  "new mirror",
  "partial maker",
  "unknown deletion",
])("previews the inverse of a synced mirror and removal (%s)", (mode) =>
  run(
    Effect.gen(function* () {
      const fixed = custom("fixed");
      const mirror = resolved(reverseSolids[0]!, "original");
      const deletion = resolved(
        mode === "conflict" ? removeBodies(madeBy("fixed")) : reverseSolids[1]!,
        mode === "partial" ? "another" : "original",
      );
      const world = yield* startWorld(
        [[mine, [fixed, mirror, deletion, ...(mode === "later" ? [custom("later")] : [])]]],
        { atEnd: true },
      );
      const fs = yield* FileSystem.FileSystem;
      const bytes = withPartDetails(
        exampleBodies(),
        (p) => ({
          ...p,
          faceFeatureIds: [[p.partId === "one" ? fixed.featureId : mirror.featureId]],
        }),
        {
          solids: ["one", "two"],
          createdBy: {
            fixed: ["one"],
            copy: ["two"],
            remove: [],
            ...(mode === "alias" ? { other: ["two"] } : {}),
            ...(mode === "partial maker" ? { split: ["one"] } : {}),
          },
        },
      );
      yield* fs.writeFile(yield* world.onshapeHasText(""), bytes);
      const edits: CadOperation[] = [];
      for (const feature of [mirror, deletion]) {
        if (
          (mode === "suppress deletion" && feature === mirror) ||
          (mode === "suppress mirror" && feature === deletion)
        )
          continue;
        edits.push(
          mode.startsWith("suppress") && !(mode === "suppress and delete" && feature === deletion)
            ? { _tag: "update-feature", feature: { ...feature, suppressed: true } }
            : { _tag: "delete-feature", featureId: feature.featureId },
        );
      }
      if (mode === "suppress addition")
        edits.push(
          addLast(
            decodeFeature({
              ...removeBodies(madeBy("fixed")),
              featureId: "extra",
              suppressed: true,
            }),
            deletion.featureId,
          ),
        );
      if (mode === "suppress lug")
        edits.push(
          addLast(
            decodeFeature({ ...removeBodies(madeBy("fixed")), featureId: "lug" }),
            deletion.featureId,
          ),
        );
      if (mode === "unknown deletion")
        edits.push({ _tag: "delete-feature", featureId: fixed.featureId });
      if (mode === "lug" || mode === "tangent") {
        const plane = (q: string, origin: string, normal: string) =>
          `qIntersectsPlane(${q},plane(vector(${origin}) * millimeter, vector(${normal})))`;
        const pick = plane(
          plane(madeBy("fixed"), mode === "tangent" ? "0,0,0" : "0,500,0", "0,1,0"),
          "0,0,500",
          "0,0,1",
        );
        edits.push(
          addLast(decodeFeature({ ...removeBodies(pick), featureId: "lug" }), fixed.featureId),
        );
      }
      if (mode === "partial maker")
        edits.push(
          addLast(
            decodeFeature({ ...removeBodies(madeBy("split")), featureId: "ambiguous" }),
            fixed.featureId,
          ),
        );
      if (mode === "new mirror")
        edits.push(
          addLast(decodeFeature({ ...mirrorOf(otherSolids), featureId: "again" }), fixed.featureId),
        );
      yield* world.edit(mine, edits);
      const result = yield* world.rebuild();
      assert.isNull(result.modelId);
      assert.strictEqual(world.onshapeCalls(), 0);
      if (["partial", "alias", "later", "conflict", "suppress mirror"].includes(mode)) {
        assert.isFalse(result.coverage!.features.every((f) => f.drawn));
        return;
      }
      assert.isTrue(result.partly?.bodyPreview);
      assert.deepEqual(
        result.coverage!.features.filter((f) => !f.drawn).map((f) => f.featureId),
        mode === "unknown deletion"
          ? ["fixed"]
          : mode === "tangent"
            ? ["lug"]
            : mode === "partial maker"
              ? ["ambiguous"]
              : [],
      );
      const shape = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
      const parts = shape.header.parts;
      const lug = mode === "lug" || mode === "suppress lug";
      assert.strictEqual(
        parts.length,
        lug ? 1 : mode === "new mirror" || mode === "suppress deletion" ? 3 : 2,
      );
      assert.strictEqual(
        parts.some((p) => p.partId === "one"),
        !lug,
      );
      const restored = parts.find((p) => p.name === "Plate two")!;
      assert.notStrictEqual(restored.partId, "two");
      const mesh = shape.header.meshes[restored.mesh]!;
      const positions = new Float32Array(new Uint8Array(shape.bytesOf("positions", mesh)).buffer);
      assert.strictEqual(positions[0]! * restored.transform[0]! + restored.transform[12]!, -2);
      assert.deepEqual(
        [...new Uint32Array(new Uint8Array(shape.bytesOf("indices", mesh)).buffer)],
        [0, 2, 1],
      );
      if (mode === "suppress") {
        yield* world.edit(
          mine,
          [mirror, deletion].map((feature) => ({ _tag: "update-feature", feature })),
        );
        const clean = yield* world.rebuild();
        assert.isUndefined(clean.partly);
        assert.isFalse(world.saved.has(mine));
      }
    }),
  ),
);

it.live.each([
  "keep",
  "remove",
  "uncertain keep",
  "uncertain remove",
  "union",
  "open",
  "suppress",
  "uncertain suppress",
])("resizes the source before a synced mirror (%s)", (mode) =>
  run(
    Effect.gen(function* () {
      const fixed = decodeFeature({
        ...custom("fixed"),
        featureType: "external",
        parameters: [],
      });
      const panel = withoutSizes.slice(0, 2);
      const uncertain = mode.startsWith("uncertain");
      const copies = uncertain ? ["local:copy:0", "local:copy:1"] : ["local:copy:0"];
      const union = otherSolids.replace(madeBy("fixed"), `qUnion([${madeBy("fixed")}])`);
      const rows =
        mode === "union"
          ? [mirrorOf(union), removeBodies(`qSubtraction(${union},${madeBy("copy")})`)]
          : reverseSolids;
      const pair = rows.map((f) => resolved(f, "original", ...(uncertain ? ["second"] : [])));
      const world = yield* startWorld(
        [
          [mine, [fixed, ...panel, ...pair]],
          [other, panel],
        ],
        {
          atEnd: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const extra = readShapeFile(exampleBodies());
      const synced = joinParts([
        { from, part: from.header.parts[0]! },
        { from: extra, part: extra.header.parts[1]! },
        ...(uncertain ? [{ from: extra, part: extra.header.parts[0]! }] : []),
      ])!;
      const input = withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
        solids: [from.header.parts[0]!.partId, "two", ...(uncertain ? ["one"] : [])],
        createdBy: { fixed: ["two"] },
      });
      const bytes = previewBodies(input, reverseSolids)!.file;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText("", "assembly"),
        withPartDetails(bytes, (p) => p, {
          solids: ["two", ...copies],
          createdBy: { fixed: ["two"], copy: copies, remove: [] },
        }),
      );
      // Compare the cache bytes around the first edit. A comparison of
      // the mirrored file would be discarded and rewritten on that edit.
      let prepared: { file: string; bytes: Uint8Array } | undefined;
      if (mode === "open") {
        const path = yield* Path.Path;
        const folder = path.join(world.stateDir, "userdata", "cad", "originals");
        yield* fs.makeDirectory(folder, { recursive: true });
        const ready = yield* Deferred.make<void>();
        const changed = yield* fs
          .watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) })
          .pipe(
            Stream.filter((event) => /^[a-f0-9]{64}$/.test(path.basename(event.path))),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.forkScoped,
          );
        yield* Deferred.await(ready);
        yield* world.rebuilds.watch({ threadId: mine }).pipe(Stream.runDrain, Effect.forkScoped);
        const event = yield* Fiber.join(changed).pipe(Effect.timeout("30 seconds"));
        const file = path.join(folder, path.basename(event.path));
        prepared = { file, bytes: yield* fs.readFile(file) };
        // The assembly can finish its own comparison after the panel.
        const draft = yield* world.mirror.readDraft({ threadId: mine });
        yield* world.rebuilds.preparePart({
          accountId: draft.manifest!.accountId,
          threadId: mine,
          source: draft.manifest!.source,
          features: draft.baseFeatures,
          featureStatuses: draft.manifest!.featureStatuses,
          variableTables: draft.variableTables,
          text: null,
          prime: false,
          shape: Effect.succeed("assembly"),
        });
        assert.lengthOf(yield* fs.readDirectory(folder), 2);
        assert.isFalse(world.saved.has(mine));
      }
      if (mode.endsWith("suppress"))
        yield* world.edit(
          mine,
          pair.map((feature) => ({
            _tag: "update-feature",
            feature: { ...feature, suppressed: true },
          })),
        );
      if (mode.endsWith("remove"))
        yield* world.edit(
          mine,
          pair.map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
        );
      yield* setValues(world, { thk: "20 mm" });
      const result = yield* world.rebuild();
      if (prepared)
        assert.isTrue(Buffer.from(prepared.bytes).equals(yield* fs.readFile(prepared.file)));
      assert.strictEqual(result.coverage?.sizes[0]?.drawn, !uncertain);
      if (uncertain) assert.deepEqual(result.coverage?.sizes[0]?.uncertainParts, ["Plate one"]);
      assert.isTrue(result.coverage?.features.every((x) => x.drawn));
      assert.isNull(result.modelId);
      const { header } = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
      assert.lengthOf(header.parts, uncertain ? 3 : 2);
      const plate = header.parts.find((p) => p.partId !== "two" && p.name !== "Plate one")!;
      assert.strictEqual(
        plate.faceFeatureIds.flat().includes(pair[0]!.featureId),
        !mode.endsWith("remove") && !mode.endsWith("suppress"),
      );
      const { min, max } = header.meshes[plate.mesh]!.bounds;
      assert.closeTo(max[2] - min[2], 0.02, 1e-6);
    }),
  ),
);

it.live.each([
  "move",
  "stale pick",
  "wrong shift",
  "after transform",
  "creator pair",
  "delete only",
  "duplicate",
  "wrong owner",
  "rounded",
  "missing makers",
])("replays the checked pre-Send shape for a size after a transform (%s)", (mode) =>
  run(
    Effect.gen(function* () {
      const panel = withoutSizes.slice(0, 2);
      const fixed = decodeFeature({
        ...custom("fixed"),
        featureType: "external",
        parameters: [],
      });
      const shift = (featureId: string, pick: string) =>
        decodeFeature({
          btType: "BTMFeature-134",
          featureId,
          name: "Shift",
          featureType: "transform",
          parameters: [
            bodyPick("entities", pick),
            {
              btType: "BTMParameterEnum-145",
              parameterId: "transformType",
              enumName: "TransformType",
              value: "TRANSLATION_3D",
            },
            ...["dx", "dy", "dz"].map((parameterId) => ({
              btType: "BTMParameterQuantity-147",
              parameterId,
              expression: parameterId === "dx" ? "100 mm" : "0 mm",
            })),
            { btType: "BTMParameterBoolean-144", parameterId: "makeCopy", value: false },
          ],
        });

      const move = shift("move", otherSolids);
      const sent = resolved(move, mode === "stale pick" ? "other" : "original");
      const prior = [
        fixed,
        ...panel,
        ...(mode === "after transform" ? [resolved(shift("already", madeBy("fixed")), "two")] : []),
      ];
      const creator = panel[1]!.featureId;
      const tail =
        mode === "delete only"
          ? [resolved(removeBodies(madeBy(creator)), "original")]
          : mode === "creator pair"
            ? [mirrorOf(madeBy(creator)), removeBodies(madeBy(creator))].map((f) =>
                resolved(f, "original"),
              )
            : [sent];
      const world = yield* startWorld(
        [
          [mine, [...prior, ...tail]],
          [other, panel],
        ],
        {
          atEnd: true,

          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const extra = readShapeFile(exampleBodies());
      const old = withPartDetails(
        joinParts([
          { from, part: { ...from.header.parts[0]!, partId: "original" } },
          { from: extra, part: extra.header.parts[1]! },
        ])!,
        (p) => ({
          ...p,
          ...(mode === "duplicate" && { name: "Plate" }),
          isSolid: true,
          ...(p.partId === "two" && { faceFeatureIds: [[fixed.featureId]] }),
        }),
        {
          solids: ["original", "two"],
          createdBy: {
            fixed: ["two"],
            [creator]: ["original"],
            ...(mode === "after transform" && { already: [] }),
          },
        },
      );
      const moved = previewBodies(
        old,
        mode === "delete only"
          ? [removeBodies(madeBy(creator))]
          : mode === "creator pair"
            ? [mirrorOf(madeBy(creator)), removeBodies(madeBy(creator))]
            : [move],
      )!.file;
      const file = yield* world.onshapeHasText("");
      const fs = yield* FileSystem.FileSystem;
      const { manifest } = yield* world.mirror.readDraft({ threadId: mine });
      world.beforeSend({
        before: {
          elementId: manifest!.source.elementId,
          microversionId: manifest!.source.microversionId,
        },
        path: file + ".old",
        prefixLength: prior.length,
        source: manifest!.source,
        accountId:
          mode === "wrong owner" ? OnshapeUserId.make("a".repeat(24)) : manifest!.accountId,
      });
      yield* fs.writeFile(
        file + ".old",
        mode === "missing makers"
          ? withPartDetails(old, (p) =>
              p.partId === "original" ? { ...p, faceFeatureIds: p.faceIds.map(() => []) } : p,
            )
          : old,
      );
      yield* fs.writeFile(
        file,
        withPartDetails(
          moved,
          (p) =>
            p.partId === "two"
              ? p
              : {
                  ...p,
                  partId: mode === "creator pair" ? "mirrored" : "original",
                  transform: p.transform.map((v, i) =>
                    i === 12 && mode === "rounded"
                      ? Math.fround(v)
                      : mode === "wrong shift" && i === 12
                        ? v + 1
                        : v,
                  ),
                  faceFeatureIds: p.faceIds.map(() => [tail[0]!.featureId]),
                },
          mode === "delete only"
            ? { solids: ["two"], createdBy: { fixed: ["two"], [creator]: [], remove: [] } }
            : mode === "creator pair"
              ? {
                  solids: ["mirrored", "two"],
                  createdBy: { fixed: ["two"], [creator]: [], copy: ["mirrored"], remove: [] },
                }
              : { solids: ["original", "two"], createdBy: { fixed: ["two"], move: [] } },
        ),
      );
      yield* setValues(world, { thk: "20 mm" });
      const result = yield* world.rebuild();
      assert.isNull(result.modelId);
      assert.strictEqual(world.onshapeCalls(), 0);
      const good = ["after transform", "creator pair", "move"].includes(mode);
      if (mode === "delete only") assert.isFalse(!!result.coverage?.sizes[0]?.drawn);
      assert.strictEqual(!!result.partly?.bodyPreview, good);
      if (good) {
        assert.isTrue(result.coverage?.sizes[0]?.drawn);
        assert.strictEqual(world.saved.get(mine)!.revision, result.draftRevision);
        const { header } = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
        const plate = header.parts.find((p) => p.partId !== "two")!;
        const { min, max } = header.meshes[plate.mesh]!.bounds;
        assert.closeTo(max[2] - min[2], 0.02, 1e-6);
        if (mode === "creator pair") assert.strictEqual(plate.partId, "local:copy:0");
        else assert.closeTo(plate.transform[12]!, from.header.parts[0]!.transform[12]! + 0.1, 1e-6);
        yield* setValues(world, { thk: "22 mm" });
        const again = yield* world.rebuild();
        const saved = world.saved.get(mine)!;
        assert.isTrue(again.coverage?.sizes[0]?.drawn);
        assert.strictEqual(saved.revision, again.draftRevision);
        const next = readShapeFile(Buffer.from(saved.bytes, "base64")).header;
        const bounds = next.meshes[next.parts.find((p) => p.partId !== "two")!.mesh]!.bounds;
        assert.closeTo(bounds.max[2] - bounds.min[2], 0.022, 1e-6);
      }
    }),
  ),
);
const resizeOrders = [
  "first",
  "last",
  "insert",
  "insert + edit",
  "shadowed",
  "partial",
  "pattern",
  "after",
];
it.live.each(resizeOrders)(
  "keeps the mirror on a plate resized %s",
  // A later engine feature has to wait for the mirrored bodies.
  (order) =>
    run(
      Effect.gen(function* () {
        const fixed = decodeFeature({
          ...custom("fixed"),
          featureType: "external",
          parameters: [],
        });
        const panel = withoutSizes.slice(0, 2);
        const world = yield* startWorld(
          [
            [mine, [fixed, ...panel]],
            [other, panel],
          ],
          {
            atEnd: true,
            variableTables: [
              studioTable(
                width,
                ["thk", "12 mm", "0.012 meter"],
                ["unused", "4 mm", "0.004 meter"],
              ),
              ...(order === "shadowed" ? [tableOf({ referenceElementId: OUTER }, [width])] : []),
              ownTable(),
            ],
          },
        );
        yield* world.rebuild(other);
        const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
        const part = from.header.parts[0]!;
        const extra = readShapeFile(exampleBodies());
        const synced = joinParts([
          { from, part },
          { from: extra, part: extra.header.parts[1]! },
        ])!;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(
          yield* world.onshapeHasText(""),
          withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
            solids: [part.partId, "two"],
            createdBy: { fixed: ["two"] },
          }),
        );
        // An earlier insertion with no geometry and a second unused size must
        // neither cancel the mirror nor be counted as shown.
        if (order.startsWith("insert")) {
          yield* world.edit(mine, [
            addLast({ ...fixed, featureId: OnshapeFeatureId.make("missing") }, fixed.featureId),
          ]);
          yield* setValues(world, { thk: "20 mm", unused: "#thk / 2" });
        }
        if (order === "first" || order === "partial" || order === "after")
          yield* setValues(world, { thk: "20 mm" });
        if (order === "shadowed") yield* setValues(world, { width: "90 mm", thk: "20 mm" });
        if (order === "pattern") yield* setValues(world, { thk: "20 mm", unused: "20 mm" });
        yield* world.edit(mine, [
          addLast(reverseSolids[0]!, panel.at(-1)!.featureId),
          addLast(reverseSolids[1]!, reflect.featureId),
        ]);
        if (order === "after") {
          const next = custom("cut");
          yield* world.edit(mine, [
            addLast(next, reverseSolids[1]!.featureId),
            addLast(decodeFeature({ ...reflect, featureId: "late" }), next.featureId),
          ]);
        }
        if (order === "partial") {
          const unavailable = decodeFeature({
            ...mirrorOf(madeBy("unknown")),
            featureId: "missing",
          });
          const dependent = decodeFeature({ ...mirrorOf(madeBy("missing")), featureId: "depends" });
          yield* world.edit(mine, [
            addLast(unavailable, panel.at(-1)!.featureId),
            addLast(dependent, unavailable.featureId),
          ]);
        }
        if (order === "pattern") {
          const row = decodeFeature({
            btType: "BTMFeature-134",
            featureId: "row",
            featureType: "linearPattern",
            name: "Row",
            parameters: [
              {
                btType: "BTMParameterEnum-145",
                enumName: "PatternType",
                value: "PART",
                parameterId: "patternType",
              },
              {
                btType: "BTMParameterEnum-145",
                enumName: "NewBodyOperationType",
                value: "NEW",
                parameterId: "operationType",
              },
              bodyPick("entities", otherSolids),
              bodyPick("directionOne", 'qCreatedBy(makeId("Top"), EntityType.FACE)'),
              {
                btType: "BTMParameterQuantity-147",
                parameterId: "distance",
                expression: "2 * #unused",
              },
              {
                btType: "BTMParameterQuantity-147",
                parameterId: "instanceCount",
                isInteger: true,
                expression: "floor((#width / #unused - 1) / 2) + 1",
              },
            ],
          });
          yield* world.edit(mine, [addLast(row, panel.at(-1)!.featureId)]);
        }
        if (order === "last") {
          const mirror = yield* world.rebuild();
          assert.isTrue(mirror.partly?.bodyPreview);
          yield* setValues(world, { thk: "20 mm" });
        }
        const updated = order === "insert + edit";
        if (updated) {
          yield* world.edit(mine, [
            {
              _tag: "update-feature",
              feature: decodeFeatureText(
                JSON.stringify(panel.at(-1)).replace('"#thk"', '"#thk + 1 mm"'),
              ),
            },
          ]);
        }
        const result = yield* world.rebuild();
        assert.isTrue(result.partly?.bodyPreview);
        assert.isNull(result.modelId);
        if (order === "partial")
          assert.match(result.coverage!.features[1]!.reason!, /earlier edit/);
        assert.deepEqual(
          result.partly?.leftOut.map((f) => f.featureId),
          order === "partial"
            ? ["missing", "depends"]
            : order === "after"
              ? ["cut", "late"]
              : order.startsWith("insert")
                ? ["missing"]
                : [],
        );
        assert.deepEqual(
          result.coverage?.features.map((f) => f.drawn),
          order === "partial"
            ? [false, false, true, true]
            : order === "after"
              ? [true, true, false, false]
              : updated
                ? [false, true, true, true]
                : order === "pattern"
                  ? [true, true, true]
                  : order === "insert"
                    ? [false, true, true]
                    : [true, true],
        );
        assert.deepEqual(
          result.coverage?.sizes.map((s) => s.drawn),
          order === "pattern"
            ? [true, true]
            : order === "shadowed"
              ? [false, true]
              : order.startsWith("insert")
                ? [true, false]
                : [true],
        );
        const { header } = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
        assert.lengthOf(header.parts, order === "pattern" ? 3 : 2);
        if (order === "pattern")
          assert.closeTo(
            header.parts[2]!.transform[14]! - header.parts[1]!.transform[14]!,
            0.04,
            1e-6,
          );
        assert.strictEqual(header.parts[0]!.partId, "two");
        const moved = header.parts[1]!;
        assert.match(moved.partId, /^local:copy:/);
        const { min, max } = header.meshes[moved.mesh]!.bounds;
        assert.closeTo(max[2] - min[2], updated ? 0.021 : 0.02, 1e-6);
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

// A removal must not erase a neighbour, leave copies of the deleted body,
// claim an unrelated size, or turn a partial drawing into a successful rebuild.
// A missing, shared or contradicted answer, or a later pick, keeps the warning.
it.live.each(["delete", "suppress"])(
  "draws an independent %s before the worker finishes",
  (action) =>
    run(
      Effect.gen(function* () {
        const tool = decodeFeature({ ...custom("tool"), featureType: "external", parameters: [] });
        const otherPart = decodeFeature({
          ...custom("other"),
          featureType: "external",
          parameters: [],
        });
        const world = yield* startWorld([[mine, [otherPart, tool]]], { atEnd: true });
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(
          yield* world.onshapeHasText(""),
          exampleBodies({ other: ["one"], tool: ["two"] }),
        );
        yield* world.edit(mine, [
          action === "delete"
            ? { _tag: "delete-feature", featureId: tool.featureId }
            : { _tag: "update-feature", feature: { ...tool, suppressed: true } },
        ]);
        const first = yield* world
          .until(
            mine,
            (s) => !!s.result?.partly?.bodyPreview || (s.rebuilding === null && !!s.result),
          )
          .pipe(Effect.forkScoped);
        const result = yield* world.rebuild();
        assert.isTrue(result.partly?.bodyPreview);
        const early = yield* Fiber.join(first);
        assert.strictEqual(early.rebuilding, result.draftRevision);
        assert.isTrue(early.result?.coverage?.features[0]?.drawn);
        assert.isTrue(result.coverage?.features[0]?.drawn);
        assert.deepEqual(result.partly?.leftOut, []);
        assert.isNull(result.modelId);
        assert.isNotNull(result.stop);
        assert.deepEqual(
          readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts.map(
            (p) => p.partId,
          ),
          ["one"],
        );
        assert.isUndefined(world.saidOfDraft.get(mine));
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

it.live.each(
  (
    [
      [
        "whole studio",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [bodyPick("entities", "qAllSolidBodies()")],
      ],
      [
        "all modifiable",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [bodyPick("entities", "qAllModifiableSolidBodies()")],
      ],
      [
        "sketch pick",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [bodyPick("entities", 'sketchEntityQuery(makeId("tool"), EntityType.VERTEX, "point")')],
      ],
      ["no body answer", exampleBodies(), []],
      ["shared body", exampleBodies({ tool: ["two"], later: ["two"] }), []],
      ["other maker", exampleBodies({ tool: ["one"], later: ["two"] }), []],
      ["missing sibling", exampleBodies({ tool: ["two", "gone"], later: [] }), []],
      [
        "later pick",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [bodyPick("entities", madeBy("tool"))],
      ],
      [
        "later face",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [{ parameterId: "entities", queries: [{ deterministicIds: ["twoF"] }] }],
      ],
      [
        "unreadable",
        exampleBodies({ tool: ["two"], later: ["one"] }),
        [bodyPick("entities", 'qCompressed(1.0,"bad",id)')],
      ],
    ] as const
  ).map(([label, file, parameters]) => ({ label, file, parameters })),
)("keeps an uncertain removal out of the drawing with $label", ({ label, file, parameters }) =>
  run(
    Effect.gen(function* () {
      const tool = decodeFeature({ ...custom("tool"), featureType: "external", parameters: [] });
      const fs = yield* FileSystem.FileSystem;
      const later = decodeFeature({ ...custom("later"), featureType: "external", parameters: [] });
      const world = yield* startWorld([[mine, [tool, decodeFeature({ ...later, parameters })]]], {
        atEnd: true,
      });
      yield* fs.writeFile(yield* world.onshapeHasText(""), file);
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: tool.featureId }]);
      const result = yield* world.rebuild();
      assert.isFalse(result.coverage?.features[0]?.drawn, label);
      assert.isFalse(world.saved.has(mine), label);
    }),
  ),
);

it.live.each(["tool", "plate", "largest", "indexed", "unsupported", "spacing", "plane", "sizes"])(
  "keeps a resized drawing with a removed creator and %s selection",
  (mode) =>
    run(
      Effect.gen(function* () {
        const tool = decodeFeature({ ...custom("tool"), featureType: "external", parameters: [] });
        const panel = withoutSizes.slice(0, 2);
        const world = yield* startWorld(
          [
            [mine, [...panel, tool]],
            [other, panel],
          ],
          {
            atEnd: true,
            variableTables: [
              studioTable(width, ["thk", "12 mm", "0.012 meter"], ["gap", "5 mm", "0.005 meter"]),
              ownTable(),
            ],
          },
        );
        yield* world.rebuild(other);
        const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
        const part = from.header.parts[0]!;
        const extra = readShapeFile(exampleBodies());
        const synced = joinParts([
          { from, part },
          { from: extra, part: extra.header.parts[1]! },
        ])!;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(
          yield* world.onshapeHasText(""),
          withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
            solids: [part.partId, "two"],
            createdBy: { [panel.at(-1)!.featureId]: [part.partId], tool: ["two"] },
          }),
        );
        const all = "qBodyType(qEverything(EntityType.BODY), BodyType.SOLID)";
        if (mode === "plane" || mode === "sizes") {
          yield* setValues(world, { thk: "20 mm" });
          if (mode === "plane") {
            const plane = decodeFeature({
              btType: "BTMFeature-134",
              featureId: "plane",
              featureType: "cPlane",
              name: "Plane",
              parameters: [
                bodyPick(
                  "entities",
                  'sketchEntityQuery(makeId("guide"), EntityType.VERTEX, "point")',
                ),
              ],
            });
            const copy = mirrorOf(all, 'qCreatedBy(makeId("plane"), EntityType.FACE)');
            yield* world.edit(mine, [
              addLast(plane, tool.featureId),
              addLast(copy, plane.featureId),
              addLast(removeBodies(`qSubtraction(${all}, ${madeBy("copy")})`), copy.featureId),
            ]);
          }
          const prior = yield* world.rebuild();
          assert.isDefined(prior.partly);
          const first = yield* world
            .until(mine, (s) => !!s.result && s.result.draftRevision > prior.draftRevision)
            .pipe(Effect.forkScoped);
          yield* world.edit(mine, [{ _tag: "delete-feature", featureId: tool.featureId }]);
          const result = yield* world.rebuild();
          const early = yield* Fiber.join(first);
          assert.strictEqual(early.rebuilding, result.draftRevision);
          assert.strictEqual(early.result?.partly?.modelId, result.partly?.modelId);
          for (const height of [0.02, 0.024]) {
            if (height === 0.024) yield* setValues(world, { thk: "24 mm" });
            const answer = height === 0.02 ? result : yield* world.rebuild();
            assert.isTrue(
              answer.coverage?.features.find((f) => f.featureId === tool.featureId)?.drawn,
            );
            assert.isFalse(
              answer.coverage?.features.some((f) => f.featureId !== tool.featureId && f.drawn),
            );
            const saved = Buffer.from(world.saved.get(mine)!.bytes, "base64");
            const header = readShapeFile(saved).header;
            assert.lengthOf(header.parts, 1);
            assert.closeTo(header.bounds.max[2] - header.bounds.min[2], height, 1e-6);
          }
          return;
        }
        if (mode === "spacing") {
          const pattern = decodeFeature({
            btType: "BTMFeature-134",
            featureId: "row",
            featureType: "linearPattern",
            name: "Row",
            parameters: [
              {
                btType: "BTMParameterEnum-145",
                enumName: "PatternType",
                value: "PART",
                parameterId: "patternType",
              },
              {
                btType: "BTMParameterEnum-145",
                enumName: "NewBodyOperationType",
                value: "NEW",
                parameterId: "operationType",
              },
              bodyPick("entities", `qSubtraction(${all}, ${madeBy(panel[1]!.featureId)})`),
              bodyPick("directionOne", 'qCreatedBy(makeId("Top"), EntityType.FACE)'),
              { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: "#gap" },
              {
                btType: "BTMParameterQuantity-147",
                parameterId: "instanceCount",
                isInteger: true,
                expression: "2",
              },
            ],
          });
          yield* setValues(world, { thk: "20 mm", gap: "32 mm" });
          yield* world.edit(mine, [addLast(pattern, tool.featureId)]);
          const prior = yield* world.rebuild();
          assert.isTrue(prior.coverage?.sizes.find((s) => s.name === "gap")?.drawn);
          yield* world.edit(mine, [{ _tag: "delete-feature", featureId: tool.featureId }]);
          const result = yield* world.rebuild();
          assert.isFalse(result.coverage?.sizes.find((s) => s.name === "gap")?.drawn);
          assert.isTrue(result.coverage?.sizes.find((s) => s.name === "thk")?.drawn);
          assert.isFalse(
            result.coverage?.features.find((f) => f.featureId === pattern.featureId)?.drawn,
          );
          return;
        }
        const ordered = `qNthElement/*pick*/(qUnion([qSubtraction(qAllSolidBodies(), ${madeBy(panel[1]!.featureId)}), ${madeBy(panel[1]!.featureId)}]), 0)`;
        const selective = mode === "largest" || mode === "indexed" || mode === "unsupported";
        const copy = mirrorOf(
          mode === "largest"
            ? "qLargest(qAllSolidBodies())"
            : mode === "indexed"
              ? ordered
              : mode === "unsupported"
                ? madeBy("missing")
                : all,
        );
        yield* setValues(world, { thk: "20 mm" });
        yield* world.edit(mine, [
          addLast(copy, tool.featureId),
          ...(selective
            ? []
            : [addLast(removeBodies(`qSubtraction(${all}, ${madeBy("copy")})`), copy.featureId)]),
        ]);
        const original = yield* world.rebuild();
        if (selective) {
          yield* world.edit(mine, [{ _tag: "delete-feature", featureId: tool.featureId }]);
          const result = yield* world.rebuild();
          const header = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header;
          if (mode === "unsupported") {
            assert.isFalse(
              result.coverage?.features.find((f) => f.featureId === copy.featureId)?.drawn,
            );
            assert.isTrue(result.coverage?.sizes[0]?.drawn);
            assert.lengthOf(header.parts, 1);
          } else {
            // The strict selection runs on the remaining bodies and mirrors the plate.
            assert.isFalse(
              result.coverage?.features.find((f) => f.featureId === tool.featureId)?.drawn,
            );
            assert.isTrue(result.partly?.doubtful.some((p) => p.partId === "two"));
            assert.lengthOf(result.partly!.made, 2);
          }
          assert.isTrue(result.partly?.made.some((p) => p.syncedPartId === part.partId));
          for (const p of header.parts.filter((p) => p.partId !== "two")) {
            const { min, max } = header.meshes[p.mesh]!.bounds;
            assert.closeTo(max[2] - min[2], 0.02, 1e-6);
          }
          return;
        }
        assert.lengthOf(original.partly!.made, 2);
        const first = yield* world
          .until(mine, (s) => !!s.result && s.result.draftRevision > original.draftRevision)
          .pipe(Effect.forkScoped);
        yield* world.edit(mine, [
          {
            _tag: "delete-feature",
            featureId: mode === "plate" ? panel[1]!.featureId : tool.featureId,
          },
        ]);
        const result = yield* world.rebuild();
        assert.isTrue(result.partly?.bodyPreview);
        const early = yield* Fiber.join(first);
        assert.strictEqual(early.rebuilding, result.draftRevision);
        assert.strictEqual(early.result?.partly?.modelId, result.partly?.modelId);
        assert.deepEqual(
          result.coverage?.features.map((f) => f.drawn),
          [true, true, true],
        );
        assert.strictEqual(result.coverage?.sizes[0]?.drawn, mode !== "plate");
        assert.lengthOf(result.partly!.made, 1);
        const { header } = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
        assert.lengthOf(header.parts, 1);
        assert.strictEqual(header.parts[0]!.name === "Plate two", mode === "plate");
        if (mode !== "plate")
          assert.closeTo(header.bounds.max[2] - header.bounds.min[2], 0.02, 1e-6);

        // With no matching cached drawing the worker must use the new size,
        // still without the removed solid or its mirrored occurrence.
        yield* setValues(world, { thk: "24 mm" });
        const changed = yield* world.rebuild();
        assert.strictEqual(changed.partly?.modelId === result.partly?.modelId, mode === "plate");
        assert.isTrue(changed.coverage?.features.every((f) => f.drawn));
        assert.strictEqual(changed.coverage?.sizes[0]?.drawn, mode !== "plate");
        const cold = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header;
        assert.lengthOf(cold.parts, 1);
        if (mode !== "plate") assert.closeTo(cold.bounds.max[2] - cold.bounds.min[2], 0.024, 1e-6);
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

// A new failing size can retain an unchanged neighbour, even after a deletion.
// A part already resized in the preceding draft must not snap back to sync.
const plateCases = [
  "unchanged",
  "resized",
  "deletion only",
  "blocked Undo",
  "custom neighbour",
  "sizes only",
];
it.live.each(plateCases)(
  "checks the last plate before keeping it with or without a deletion (%s)",
  (mode) =>
    run(
      Effect.gen(function* () {
        const neighbour = mode === "custom neighbour";
        const resized = mode === "resized" || neighbour;
        const deletionOnly = mode === "deletion only";
        const tool = decodeFeature({ ...custom("tool"), featureType: "external", parameters: [] });
        const panel = withoutSizes.slice(0, 2);
        const otherPlate = decodeFeatureText(
          JSON.stringify(panel[1])
            .replaceAll("#thk", "#height")
            .replaceAll(panel[1]!.featureId, "tall")
            .replace('"Base"', '"Tall"'),
        );
        const both = [...panel, otherPlate];
        const customPlate = decodeFeature({
          ...custom("unbuilt"),
          featureType: "external",
          parameters: [
            { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "#height" },
          ],
        });
        const fs = yield* FileSystem.FileSystem;
        let saved: string | undefined;
        const world = yield* startWorld(
          [
            [mine, [...both, ...(neighbour ? [customPlate] : []), tool]],
            [other, both],
          ],
          {
            atEnd: true,
            variableTables: [
              studioTable(
                width,
                ["thk", "12 mm", "0.012 meter"],
                ["height", "32 mm", "0.032 meter"],
              ),
              ownTable(),
            ],
          },
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFile: (path) =>
              saved && path.endsWith(saved + ".cadm") ? Effect.never : fs.readFile(path),
          }),
        );
        yield* world.rebuild(other);
        const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
        const extra = readShapeFile(exampleBodies());
        const plates = from.header.parts.map((part) => ({
          ...part,
          partId: "synced-" + part.name,
        }));
        const synced = joinParts([
          ...plates.map((part) => ({ from, part })),
          ...(neighbour ? [{ from: extra, part: extra.header.parts[0]! }] : []),
          { from: extra, part: extra.header.parts[1]! },
        ])!;
        const [small, large] = plates;
        yield* fs.writeFile(
          yield* world.onshapeHasText(""),
          withPartDetails(
            synced,
            (p) => ({
              ...p,
              isSolid: true,
              ...(p.partId === "one" && { faceFeatureIds: [[customPlate.featureId]] }),
            }),
            {
              solids: [small!.partId, large!.partId, "two", ...(neighbour ? ["one"] : [])],
              createdBy: {
                [panel[1]!.featureId]: [small!.partId],
                tall: [large!.partId],
                tool: ["two"],
                ...(neighbour && { unbuilt: ["one"] }),
              },
            },
          ),
        );
        if (mode !== "sizes only") {
          if (!deletionOnly) {
            yield* setValues(world, { height: "40 mm", ...(resized && { thk: "16 mm" }) });
            yield* world.rebuild();
          }
          yield* world.edit(mine, [{ _tag: "delete-feature", featureId: tool.featureId }]);
          // The next edit can interrupt the Undo read after the drawing is published.
          if (mode === "blocked Undo")
            world.afterSave(
              Effect.sync(() => {
                saved ??= world.saved.get(mine)?.modelId;
              }),
            );
          const before = yield* world.rebuild();
          assert.isDefined(before.partly);
          if (mode === "blocked Undo") assert.strictEqual(saved, before.partly.modelId);
        }
        yield* setValues(world, { ...(!deletionOnly && { height: "40 mm" }), thk: "0 mm" });
        const result = yield* world.rebuild();
        assert.isDefined(result.partly);
        const bytes = Buffer.from(world.saved.get(mine)!.bytes, "base64");
        const { header } = readShapeFile(bytes);
        assert.strictEqual(
          header.parts.some((p) => p.partId === "two"),
          mode === "sizes only",
        );
        if (mode !== "sizes only")
          assert.isTrue(
            result.coverage?.features.some((f) => f.featureId === tool.featureId && f.drawn),
          );
        assert.include(
          result.coverage?.sizes.find((s) => s.name === "thk")?.missingParts ?? [],
          small!.name,
        );
        if (mode === "resized" || mode === "sizes only")
          assert.isTrue(result.coverage?.sizes.find((s) => s.name === "height")?.drawn);
        if (neighbour) {
          const height = result.coverage?.sizes.find((s) => s.name === "height");
          assert.isFalse(height?.drawn);
          assert.deepEqual(height?.missingParts, ["Plate one"]);
        }
        assert.lengthOf(header.parts, mode === "resized" ? 1 : 2);
        assert.strictEqual(
          header.parts.some((p) => p.partId === small!.partId),
          !resized && mode !== "sizes only",
        );
        const expectedHeight = deletionOnly ? 0.032 : 0.04;
        const tall = header.parts.find((p) => p.name === large!.name)!;
        const { bounds } = readShapeFile(
          joinParts([{ from: readShapeFile(bytes), part: tall }])!,
        ).header;
        assert.closeTo(bounds.max[2] - bounds.min[2], expectedHeight, 1e-6);
      }),
    ),
);

// A deleted custom feature has no status row. Its retained solid is still
// present even if a different edit has a usable replacement.
it.live.each(["delete", "suppress"])("does not claim a %s with a doubtful solid", (mode) =>
  run(
    Effect.gen(function* () {
      const fixed = decodeFeature({ ...custom("tool"), featureType: "external", parameters: [] });
      const panel = withoutSizes.slice(0, 2);
      const world = yield* startWorld(
        [
          [mine, [fixed, ...panel]],
          [other, panel],
        ],
        {
          atEnd: true,
          variableTables: [
            studioTable(width, ["thk", "12 mm", "0.012 meter"], ["unused", "4 mm", "0.004 meter"]),
            ownTable(),
          ],
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const part = from.header.parts[0]!;
      const extra = readShapeFile(exampleBodies());
      const synced = joinParts([
        { from, part },
        { from: extra, part: extra.header.parts[1]! },
      ])!;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
          solids: [part.partId, "two"],
          createdBy: { tool: ["two"] },
        }),
      );
      yield* world.edit(mine, [
        mode === "delete"
          ? { _tag: "delete-feature", featureId: fixed.featureId }
          : { _tag: "update-feature", feature: { ...fixed, suppressed: true } },
      ]);
      yield* setValues(world, { thk: "20 mm" });
      const result = yield* world.rebuild();
      assert.isTrue(result.partly?.doubtful.some((p) => p.partId === "two"));
      assert.lengthOf(result.partly!.made, 1);
      assert.isFalse(result.coverage?.features[0]?.drawn);
    }),
  ),
);

// A missing exclusion inside a union must not mirror the excluded solid.
// When the size still works, report just that size as drawn.
it.live("keeps a resized plate when a mirror lacks a nested body answer", () =>
  run(
    Effect.gen(function* () {
      const fixed = decodeFeature({ ...custom("fixed"), featureType: "external", parameters: [] });
      const panel = withoutSizes.slice(0, 2);
      const world = yield* startWorld(
        [
          [mine, [fixed, ...panel]],
          [other, panel],
        ],
        {
          robot: true,
          estimate: () => Effect.succeed({ file: new Uint8Array([1]), boxes: new Map() }),
          atEnd: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const bytes = Buffer.from(world.saved.get(other)!.bytes, "base64");
      const id = readShapeFile(bytes).header.parts[0]!.partId;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        withPartDetails(bytes, (p) => ({ ...p, isSolid: true }), {
          solids: [id],
          createdBy: { empty: [] },
        }),
      );
      const all = "qBodyType(qEverything(EntityType.BODY), BodyType.SOLID)";
      const except = madeBy("empty") + ", " + madeBy("fixed");
      yield* world.edit(mine, [
        addLast(mirrorOf(`qSubtraction(${all}, qUnion([${except}]))`), panel.at(-1)!.featureId),
        addLast(
          removeBodies(`qSubtraction(${all}, qUnion([${except}, ${madeBy("copy")}]))`),
          reflect.featureId,
        ),
      ]);
      const missing = yield* world.rebuild();
      assert.isUndefined(missing.partly);
      assert.deepEqual(
        missing.coverage?.features.map((f) => f.drawn),
        [false, false],
      );
      assert.match(missing.coverage!.features[0]!.reason!, /synced list/);
      // Hold the saved plate until the panel has received a picture with the mirror.
      const input = { threadId: mine };
      world.showStudio((yield* world.mirror.readDraft(input)).manifest!.source);
      const checked = yield* SubscriptionRef.make<CadLocalRebuild["preview"]>(undefined);
      const states = Stream.zipLatestAll(
        world.rebuilds.watch(input),
        SubscriptionRef.changes(checked),
      ).pipe(Stream.map(([state, preview]) => (preview ? { ...state, preview } : state)));
      const released = yield* Deferred.make<void>();
      const issued = yield* Deferred.make<CadLocalRebuild>();
      const delivered = yield* Deferred.make<CadLocalRebuild>();
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const revision = missing.draftRevision + 1;
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* world.rebuilds
        .withEstimates(input, states, () =>
          Effect.succeed({
            modelId: "temporary",
            relativeUrl: "/temp",
            release: () => Deferred.doneUnsafe(released, Exit.void),
          }),
        )
        .pipe(
          Stream.runForEach((state) => {
            if (state.result?.draftRevision === revision && state.rebuilding === null)
              return Deferred.succeed(delivered, state);
            if (state.estimate) return Deferred.succeed(issued, state);
            return Deferred.succeed(started, undefined);
          }),
          Effect.withTracer(tracer),
          Effect.forkScoped,
        );
      yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
      world.beforeSave(Deferred.await(resume));
      yield* setValues(world, { thk: "20 mm" });
      const first = yield* Deferred.await(issued).pipe(
        Effect.timeout("5 seconds"),
        Effect.ensuring(Deferred.succeed(resume, undefined)),
      );
      assert.deepEqual(
        first.estimate?.coverage?.features.map((f) => f.drawn),
        [true, true],
      );
      const terminal = yield* Deferred.await(delivered).pipe(Effect.timeout("10 seconds"));
      assert.isUndefined(terminal.estimate);
      assert.isTrue(yield* Deferred.isDone(released));
      assert.isUndefined((yield* world.rebuilds.current(input)).estimate);
      const changed = terminal.result!;
      assert.isTrue(
        spans
          .flatMap((span) => span.events)
          .some(([name]) => name.includes("CAD size estimate comparison skipped")),
      );
      yield* SubscriptionRef.set(checked, {
        _tag: "ready",
        draftRevision: revision,
        batchId: CadBatchId.make("checked"),
        featureIds: {},
        modelId: "exact",
      });
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
      assert.deepEqual(
        changed.coverage?.features.map((f) => f.drawn),
        [false, false],
      );
      assert.match(changed.coverage!.features[0]!.reason!, /synced list/);
      assert.isTrue(changed.coverage?.sizes[0]?.drawn);
      const { header } = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
      assert.lengthOf(header.parts, 1);
      const { min, max } = header.meshes[0]!.bounds;
      assert.closeTo(max[2] - min[2], 0.02, 1e-6);
    }),
  ),
);

it.live("never publishes an unchanged synced plate for a missing body answer", () =>
  run(
    Effect.gen(function* () {
      const tool = custom("fixed");
      const world = yield* startWorld(
        [
          [mine, [...plate, tool]],
          [other, plate],
        ],
        { atEnd: true },
      );
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      yield* world.edit(mine, [addLast(mirrorOf(madeBy("fixed")), tool.featureId)]);
      const result = yield* world.rebuild();
      assert.isUndefined(result.partly);
      assert.isFalse(world.saved.has(mine));
      assert.isFalse(result.coverage?.features[0]?.drawn);
    }),
  ),
);

it.live("publishes the drawing and accepts a new edit while its Undo read is blocked", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const reading = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let saved: string | undefined;
      const world = yield* startWorld([[mine, bodySources]], { atEnd: true }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: (path) =>
            fs.readFile(path).pipe(
              Effect.tap(() =>
                saved && path.endsWith(saved + ".cadm")
                  ? Deferred.succeed(reading, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                    )
                  : Effect.void,
              ),
            ),
        }),
      );
      const source = yield* world.onshapeHasText("", "one");
      yield* fs.writeFile(source, exampleBodies({ tool: ["one"], spent: [] }));
      world.afterSave(
        Effect.sync(() => {
          saved ??= world.saved.get(mine)?.modelId;
        }),
      );
      yield* world.edit(mine, [addLast(reflect, OnshapeFeatureId.make("spent"))]);
      const first = yield* world.rebuild().pipe(Effect.forkScoped);
      yield* Deferred.await(reading).pipe(Effect.timeout("5 seconds"));
      const published = yield* Fiber.join(first).pipe(Effect.timeout("2 seconds"));
      assert.strictEqual(published.partly?.modelId, saved);
      yield* world.edit(mine, [addLast(removeBodies(madeBy("tool")), reflect.featureId)]);
      const next = yield* world.rebuild().pipe(Effect.timeout("5 seconds"));
      assert.isAbove(next.draftRevision, published.draftRevision);
      assert.isDefined(next.partly);
      assert.notStrictEqual(next.partly?.modelId, saved);
      assert.isTrue(yield* Deferred.isDone(interrupted));
    }),
  ),
);

it.live("reuses a finished drawing across Undo and Redo until body answers change", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, bodySources]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      const synced = Effect.fnUntraced(function* (id: string) {
        const file = yield* world.onshapeHasText("", id);
        yield* fs.writeFile(file, exampleBodies({ tool: [id], spent: [] }));
      });
      let builds = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "LocalBuilder.build") builds++;
          return new Tracer.NativeSpan(options);
        },
      });
      const step = Effect.fnUntraced(function* (op: CadOperation) {
        yield* world.edit(mine, [op]);
        const result = yield* world.rebuild().pipe(Effect.withTracer(tracer));
        const saved = world.saved.get(mine)!;
        assert.strictEqual(saved.revision, result.draftRevision);
        assert.strictEqual(result.partly?.modelId, saved.modelId);
        return { bytes: saved.bytes, coverage: result.coverage };
      });
      yield* synced("one");
      const erase = addLast(removeBodies(madeBy("tool")), reflect.featureId);
      const undo = { _tag: "delete-feature", featureId: OnshapeFeatureId.make("remove") } as const;
      const original = yield* step(addLast(reflect, OnshapeFeatureId.make("spent")));
      const deleted = yield* step(erase);
      assert.notStrictEqual(original.bytes, deleted.bytes);
      assert.isAbove(builds, 0);
      builds = 0;
      assert.deepEqual(yield* step(undo), original);
      assert.deepEqual(yield* step(erase), deleted);
      assert.deepEqual(yield* step(undo), original);
      assert.strictEqual(builds, 0);
      assert.isUndefined(world.saidOfDraft.get(mine));
      const click = (yield* world.rebuilds.current({ threadId: mine })).result;
      assert.strictEqual(click?.draftRevision, world.saved.get(mine)!.revision);
      assert.isNull(click?.modelId);
      assert.isUndefined(click?.partly);
      assert.isUndefined(click?.coverage);
      // A blank first frame would flip the viewer back to the synced
      // orientation. Only the worker's replacement may resolve the pick.
      const input = { threadId: mine };
      const shown = world.saved.get(mine)!;
      const first = yield* world.rebuilds.watch(input, "observe").pipe(
        Stream.filter((state) => state.rebuilding === shown.revision),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("5 seconds"),
        Effect.forkScoped({ startImmediately: true }),
      );
      world.beforeSave(Effect.die("Could not save the replacement"));
      const failed = yield* Effect.flip(world.rebuilds.rebuild(input, "pick"));
      assert.deepInclude(failed, { _tag: "CadRequestError", reason: "storage-failed" });
      const frame = yield* Fiber.join(first);
      assert.strictEqual(frame.result?.partly?.modelId, shown.modelId);
      assert.deepEqual(frame.result?.coverage, original.coverage);
      assert.isUndefined((yield* world.rebuilds.current(input)).result?.partly);
      world.beforeSave(Effect.void);
      const checked = yield* world.rebuilds.rebuild(input, "pick");
      assert.strictEqual(checked.partly?.modelId, shown.modelId);
      assert.notStrictEqual(checked, frame.result);
      assert.strictEqual(checked, (yield* world.rebuilds.current(input)).result);
      yield* synced("two");
      assert.notStrictEqual((yield* step(erase)).bytes, deleted.bytes);
      assert.isAbove(builds, 0);
    }),
  ),
);

it.live("keeps the synced custom bodies without loading cached or missing studios by default", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const features = [
        { ...bodySources[0]!, namespace },
        { ...bodySources[1]!, namespace: `e${"4".repeat(24)}::m${"5".repeat(24)}` },
      ];
      let reads = 0;
      let sessions = 0;
      const world = yield* startWorld([[mine, features]], {
        atEnd: true,
        bridge: {
          session: Stream.succeed(signedIn).pipe(Stream.tap(() => Effect.sync(() => sessions++))),
          call: () => Effect.sync(() => (++reads, studio)),
        },
      });
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      // An older build already saved the first studio. The second would require a download.
      const seed = yield* featureSources(
        path.join(world.stateDir, "userdata", "cad", "feature-studios"),
        {
          session: Stream.succeed(signedIn),
          call: () => Effect.succeed(studio),
        },
      );
      const cached = yield* seed({ ...draft.manifest!, features: features.slice(0, 1) }, true);
      assert.strictEqual(cached.length, 1);
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        exampleBodies({ tool: ["one"], spent: [] }),
      );
      yield* world.edit(mine, [addLast(reflect, OnshapeFeatureId.make("spent"))]);
      const { result } = yield* world.until(mine, (s) => !!s.result && s.rebuilding === null);
      assert.strictEqual(reads, 0);
      assert.strictEqual(sessions, 0);
      assert.strictEqual(result?.stop?.reason, "not-supported");
      assert.strictEqual(result?.partly?.made.length, 1);
      const saved = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
      assert.strictEqual(saved.header.parts.length, 3);
    }),
  ),
);

// With no size edit the direct preview can be the final picture. It must
// carry the same uncertainty as a worker picture after an undrawn move.
it.live("marks a plane deletion after an undrawn move in the direct preview", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, [...bodySources]]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        exampleBodies({ tool: ["two"], spent: ["one"] }),
      );
      const move = decodeFeature({
        btType: "BTMFeature-134",
        featureId: "Move",
        featureType: "transform",
        name: "Move",
        parameters: [
          bodyPick("entities", madeBy("tool")),
          {
            btType: "BTMParameterEnum-145",
            enumName: "TransformType",
            parameterId: "transformType",
            value: "TRANSLATION_3D",
          },
          ...["dx", "dy", "dz"].map((parameterId) => ({
            btType: "BTMParameterQuantity-147",
            parameterId,
            expression: parameterId === "dx" ? "#floor * -10" : "0 mm",
          })),
          { btType: "BTMParameterBoolean-144", parameterId: "makeCopy", value: false },
        ],
      });
      const plane = removeBodies(
        "qInFrontOfPlane(qAllSolidBodies(),plane(vector(1.5,0,0)*meter,vector(1,0,0)))",
      );
      yield* world.edit(mine, [
        addLast(move, OnshapeFeatureId.make("spent")),
        addLast(plane, move.featureId),
      ]);
      const result = yield* world.rebuild();
      assert.deepEqual(
        result.coverage?.features.map((f) => f.drawn),
        [false, true],
      );
      assert.isTrue(result.coverage?.features[1]?.unchecked);
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

it.live("a suppressed addition leaves live bodies available to later picks", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, [...bodySources]]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        exampleBodies({ tool: ["one"], spent: [] }),
      );
      const removal = { ...removeBodies(solids), suppressed: true };
      yield* world.edit(mine, [
        addLast(reflect, OnshapeFeatureId.make("spent")),
        addLast(removal, reflect.featureId),
        addLast(
          decodeFeature({ ...mirrorOf(madeBy("copy")), featureId: "again" }),
          removal.featureId,
        ),
      ]);
      const result = yield* world.rebuild();
      assert.isTrue(result.coverage?.features.every((f) => f.drawn));
      assert.deepEqual(result.partly?.leftOut, []);
      assert.lengthOf(
        readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts,
        4,
      );
    }),
  ),
);

it.live("mirrors and deletes whole bodies while the real rebuild stops on a custom feature", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, [...bodySources]]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* world.onshapeHasText("");
      yield* fs.writeFile(path, exampleBodies({ tool: ["one", "wire"], spent: [] }));
      yield* world.edit(mine, [addLast(reflect, OnshapeFeatureId.make("spent"))]);
      const first = yield* world.rebuild();
      assert.strictEqual(first.stop?.reason, "not-supported");
      assert.strictEqual(first.partly?.made.length, 1);
      // The stopped original still needs an early exact preview while the second edit runs.
      const interim = yield* world
        .until(
          mine,
          (state) =>
            state.rebuilding !== null &&
            state.rebuilding > first.draftRevision &&
            state.result?.draftRevision === state.rebuilding &&
            !!state.result.partly?.bodyPreview,
        )
        .pipe(Effect.forkScoped);
      const saved = () => readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64"));
      assert.strictEqual(saved().header.parts.length, 3);
      yield* world.edit(mine, [
        addLast(removeBodies(`qSubtraction(${solids}, ${madeBy("copy")})`), reflect.featureId),
      ]);
      const result = yield* world.rebuild();
      assert.isNull(result.modelId);
      assert.isUndefined(world.saidOfDraft.get(mine));
      assert.propertyVal(yield* Fiber.join(interim), "original", "incomplete");
      assert.deepInclude(result.partly, { leftOut: [], doubtful: [], bodyPreview: true });
      assert.deepEqual(
        result.partly?.features.slice(-2).map((f) => f.status),
        ["OK", "OK"],
      );
      const { header, bytesOf } = saved();
      assert.deepEqual(
        header.parts.map((p) => p.name),
        ["Plate two", "Plate one"],
      );
      assert.isUndefined(header.bodyQueries);
      assert.strictEqual(header.meshes.length, 2);
      assert.deepEqual(header.bounds, { min: [-1, 0, 0], max: [2, 1, 2] });
      const copy = header.parts[1]!;
      assert.deepEqual(copy.color, [24, 48, 72, 255]);
      assert.deepEqual(result.partly?.made, [{ partId: copy.partId, name: copy.name }]);
      assert.notInclude(copy.faceIds, "oneF");
      assert.isNotEmpty(copy.edgeIds);
      assert.isTrue(copy.edgeIds.every((id) => id === ""));
      assert.isUndefined(result.partly?.level);

      // A checked shape with the two untouched originals contradicts the reflected copy.
      const folder = (yield* Path.Path).join(world.stateDir, "userdata", "cad-models");
      yield* fs.makeDirectory(folder, { recursive: true });
      const exact = exampleBodies();
      const exactId = NodeCrypto.createHash("sha256").update(exact).digest("hex");
      const { modelId, made } = result.partly!;
      yield* fs.writeFile(folder + "/" + exactId + ".cadm", exact);
      yield* fs.writeFile(
        folder + "/" + modelId + ".cadm",
        Buffer.from(world.saved.get(mine)!.bytes, "base64"),
      );
      const compare = (draftRevision: number) =>
        world.rebuilds.comparePreview({
          threadId: mine,
          draftRevision,
          localModelId: modelId,
          onshapeModelId: exactId,
          made,
        });
      assert.isNull(yield* compare(first.draftRevision));
      assert.strictEqual(yield* compare(result.draftRevision), "differs");
      assert.isTrue(world.rebuilds.isBlocked(result.partly!));
      assert.isUndefined((yield* world.rebuild()).partly?.bodyPreview);
      const mesh = header.meshes[copy.mesh]!;
      assert.deepEqual(
        [...new Uint32Array(new Uint8Array(bytesOf("indices", mesh)).buffer)],
        [0, 2, 1],
      );
      assert.strictEqual(
        new Int16Array(new Uint8Array(bytesOf("normals", mesh)).buffer)[0],
        -32767,
      );
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

it.live("keeps the mirrored body readable when the worker can only rebuild the plate", () =>
  run(
    Effect.gen(function* () {
      const tool = custom("tool");
      const world = yield* startWorld(
        [
          [mine, [...plate, tool]],
          [other, plate],
        ],
        { atEnd: true },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const part = from.header.parts[0]!;
      const extra = readShapeFile(exampleBodies());
      const synced = joinParts([
        { from, part },
        { from: extra, part: extra.header.parts[1]! },
      ])!;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(""),
        withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
          solids: [part.partId, "two"],
          createdBy: { tool: ["two"] },
        }),
      );
      const saves: string[] = [];
      world.afterSave(
        Effect.sync(() => {
          saves.push(world.saved.get(mine)!.modelId);
        }),
      );
      const bodies = 'qEntityFilter(qCreatedBy(makeId("tool")), EntityType.BODY)';
      yield* world.edit(mine, [addLast(mirrorOf(bodies), tool.featureId)]);
      const interim = yield* world
        .until(mine, (s) => s.rebuilding !== null && !!s.result?.partly?.bodyPreview)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const result = yield* world.rebuild();
      const first = (yield* Fiber.join(interim)).result!;
      assert.strictEqual(first.draftRevision, result.draftRevision);
      assert.strictEqual(first.stop?.reason, "not-compared");
      assert.strictEqual(result.stop?.reason, "not-supported");
      assert.strictEqual(result.partly, first.partly);
      assert.deepEqual(saves, [result.partly!.modelId]);
      assert.lengthOf(readIds(world.saved.get(mine)!.bytes), 3);

      // Changing the plate must keep the mirror and replace the resized solid.
      yield* world.edit(mine, [thickness("20 mm")]);
      const next = yield* world.rebuild();
      assert.isAbove(next.draftRevision, result.draftRevision);
      assert.isTrue(next.partly?.bodyPreview);
      assert.notStrictEqual(next.partly?.modelId, first.partly?.modelId);
      assert.lengthOf(readIds(world.saved.get(mine)!.bytes), 3);
      assert.deepEqual(
        next.coverage?.features.map((f) => f.drawn),
        [true, true],
      );
      assert.deepEqual(saves, [first.partly!.modelId, next.partly!.modelId]);
    }),
  ),
);

it.live("replays the whole draft without exact body picks or with an unsupported suffix", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const known = { tool: ["one"], spent: [] };
      const remove = removeBodies(madeBy("tool"));
      for (const [makers, later, atEnd = true] of [
        [known, undefined, false],
        // A cut can make faces without making a solid. Its empty body
        // answer cannot identify which plate owns the faces to exclude.
        [
          known,
          removeBodies(
            'qSubtraction(qCreatedBy(makeId("tool"), EntityType.BODY), qOwnerBody(qCreatedBy(makeId("spent"))))',
          ),
        ],
        [known, decodeFeature({ ...remove, suppressionConfigured: true })],
        [
          known,
          decodeFeature({
            ...remove,
            parameters: [
              {
                ...bodyPick("entities", madeBy("tool")),
                queries: [
                  {
                    btType: "BTMIndividualQuery-138",
                    queryString: "query=" + madeBy("tool") + ";",
                    deterministicIds: ["two"],
                  },
                ],
              },
            ],
          }),
        ],
        [undefined, undefined],
        [{ tool: ["one"] }, undefined],
        [{ tool: ["one"], spent: [] }, removeBodies("qEverything(EntityType.BODY)")],
      ] as const) {
        const world = yield* startWorld([[mine, [...bodySources]]], { puppet: true, atEnd });
        const path = yield* world.onshapeHasText("");
        yield* fs.writeFile(path, exampleBodies(makers));
        yield* world.edit(mine, [
          addLast(reflect, OnshapeFeatureId.make("spent")),
          ...(later ? [addLast(later, reflect.featureId)] : []),
        ]);
        let saved = false;
        world.afterSave(
          Effect.sync(() => {
            saved = true;
          }),
        );
        const result = yield* world.rebuild();
        assert.isTrue(yield* fs.exists(path + ".asked"));
        if (makers === known && later) {
          assert.isTrue(saved);
          assert.deepEqual(
            result.coverage?.features.map((f) => f.drawn),
            [true, false],
          );
          assert.deepEqual(
            result.partly?.leftOut.map((f) => f.featureId),
            [later.featureId],
          );
          assert.lengthOf(
            readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts,
            3,
          );
        } else {
          assert.isFalse(saved);
          assert.isUndefined(result.partly?.bodyPreview);
        }
      }
    }),
  ),
);

it.live("hands an interim mirror to the trusted local rebuild without ending an agent check", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      yield* world.rebuild();
      const bytes = Buffer.from(world.saved.get(mine)!.bytes, "base64");
      const { partId } = readShapeFile(bytes).header.parts[0]!;
      const id = plate.at(-1)!.featureId;
      const path = yield* world.onshapeHasText("");
      yield* fs.writeFile(
        path,
        withPartDetails(bytes, (p) => ({ ...p, isSolid: true }), {
          solids: [partId],
          createdBy: { [id]: [partId] },
        }),
      );
      const mirror = mirrorOf(madeBy(id));
      yield* world.edit(mine, [addLast(mirror, id)]);
      const seen: CadLocalRebuild[] = [];
      const watching = yield* world.rebuilds.watch({ threadId: mine }).pipe(
        Stream.tap((state) =>
          Effect.sync(() => {
            seen.push(state);
          }),
        ),
        Stream.filter(
          (state) =>
            state.rebuilding === null && state.result?.features.length === plate.length + 1,
        ),
        Stream.runHead,
        Effect.timeout("15 seconds"),
        Effect.forkScoped,
      );
      const result = yield* world.rebuild();
      yield* Fiber.join(watching);
      assert.isTrue(
        seen.some((s) => s.rebuilding === result.draftRevision && s.result?.partly?.bodyPreview),
      );
      assert.isNull(result.stop, JSON.stringify(result.stop));
      assert.isString(result.modelId);
      assert.isDefined(result.namedFaces);
      assert.isUndefined(result.partly);
      assert.deepEqual(world.saidOfDraft.get(mine), result);
      assert.strictEqual(world.saved.get(mine)?.modelId, result.modelId);
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

it.live("D1 D5 S4 rebuilds an edited draft without touching the draft or Onshape", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const first = yield* world.rebuild();
      assert.isNull(first.stop, JSON.stringify(first.stop));
      const before = world.saved.get(mine)!;

      yield* world.edit(mine, [thickness("20 mm")]);
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      const rebuilding = yield* world.until(mine, (state) => state.rebuilding === draft.revision);
      assert.notProperty(rebuilding, "original");
      const second = yield* world.rebuild();
      assert.isNull(second.stop, JSON.stringify(second.stop));
      assert.deepInclude(second, { draftRevision: draft.revision, leftOut: [] });
      assert.isNotNull(second.modelId);
      assert.strictEqual(world.saved.get(mine)!.revision, draft.revision);
      assert.notStrictEqual(world.saved.get(mine)!.bytes, before.bytes);
      assert.deepEqual(yield* world.mirror.readDraft({ threadId: mine }), draft);
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

it.live("W3 names Onshape's own faces, whatever the draft has done to them", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const { featureId } = named("Base");
      const { syncedFaces = [], namedFaces = [] } = yield* world.rebuild();
      const cap = (end: string) =>
        `qCapEntity(makeId("${featureId}"), CapType.${end}, EntityType.FACE)`;
      assert.sameMembers(
        syncedFaces.map(({ face }) => face),
        [cap("START"), cap("END")],
      );
      for (const { part } of syncedFaces)
        assert.strictEqual(part, `qCreatedBy(makeId("${featureId}"), EntityType.BODY)`);
      assert.lengthOf(namedFaces, 2);
      // Without the base there is nothing of it left here, and Onshape's shape is as it was.
      yield* world.edit(mine, [
        { _tag: "update-feature", feature: { ...named("Base"), suppressed: true } },
      ]);
      assert.deepEqual((yield* world.rebuild()).syncedFaces, syncedFaces);
    }),
  ),
);

it.live(
  "S2 a stop at someone's feature with a name that only Onshape can fill in says its type",
  () =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld();
        const drive = { ...custom("mine-1"), featureType: "wingRib" };
        yield* world.edit(mine, [addLast({ ...drive, name: "#shownAs" }, named("Boss").featureId)]);
        assert.strictEqual((yield* world.rebuild()).stop?.unbuildable, "wingRib");
        yield* world.edit(mine, [
          { _tag: "update-feature", feature: { ...drive, name: "Rib #count" } },
        ]);
        assert.strictEqual((yield* world.rebuild()).stop?.unbuildable, "Rib #count");
      }),
    ),
);

it.live("S2 S3 a stop names its feature, and every change that is not in the shape", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const stopAt = custom("mine-1");
      yield* world.edit(mine, [
        thickness("20 mm"),
        addLast(stopAt, named("Boss").featureId),
        { _tag: "delete-feature", featureId: bracket.at(-1)!.featureId },
      ]);
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, {
        featureId: stopAt.featureId,
        reason: "not-supported",
        unbuildable: "Someone's feature",
      });
      assert.isNotNull(result.modelId);
      // The size comes before the stop. The deleted fillet stood behind features that are not built.
      assert.deepEqual(changesOf(result), [
        "added Someone's feature",
        `deleted ${bracket.at(-1)!.name}`,
      ]);
      // N3: whoever sees the shape later hears all of this too.
      assert.deepEqual(world.saidOfDraft.get(mine), result);
    }),
  ),
);

it.live("requires a baseline match even when the downloaded feature builds a solid", () =>
  run(
    Effect.gen(function* () {
      const customPart = decodeFeature({ ...heel, featureType: "block", parameters: [] });
      const contents = `FeatureScript 2045;
        import(path : "onshape/std/geometry.fs", version : "2045.0");
        export const block = defineFeature(function(context is Context, id is Id, definition is map)
        precondition {}
        {
          fCuboid(context, id + "box", {
            "corner1" : vector(0, 0, 0) * millimeter,
            "corner2" : vector(7, 2, 3) * millimeter
          });
        });`;
      let reads = 0;
      // The standard parent has no namespace of its own. Only its active
      // child needs a library. Suppressed children must not start reads.
      const skipped = {
        ...customPart,
        featureId: "hidden",
        namespace: `e${"9".repeat(24)}::m${"8".repeat(24)}`,
      };
      const parent = decodeFeature({
        ...named("#width"),
        subFeatures: [customPart, { ...skipped, suppressed: true }],
      });
      const hidden = decodeFeature({
        ...named("#thk"),
        suppressed: true,
        subFeatures: [skipped],
      });
      const world = yield* startWorld([[mine, [parent, hidden]]], {
        loadFeatureStudios: true,
        bridge: {
          session: Stream.succeed(signedIn),
          call: () =>
            Effect.sync(() => {
              reads++;
              return { ...studio, body: { ...studio.body, contents } };
            }),
        },
      });
      const fs = yield* FileSystem.FileSystem;
      const file = yield* world.onshapeHasText("");
      yield* fs.writeFile(file, exampleBodies());
      const { result } = yield* world.until(
        mine,
        (state) => state.result?.stop?.reason === "differs-from-onshape",
      );
      assert.strictEqual(result?.features[0]?.status, "OK");
      assert.strictEqual(result?.originalStop?.reason, "differs-from-onshape");
      assert.isNull(result?.modelId);
      assert.notProperty(result, "syncedFaces");
      assert.isFalse(world.saved.has(mine));
      assert.strictEqual(reads, 1);
    }),
  ),
);

it.live("W3 shows no shape when the unedited part is not built as Onshape has it", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      yield* world.edit(mine, [thickness("20 mm")]);
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, { featureId: null, reason: "differs-from-onshape" });
      assert.deepEqual(result.originalStop, result.stop!);
      assert.isNull(result.modelId);
      assert.notProperty(result, "syncedFaces");
      assert.isFalse(world.saved.has(mine));
      // The change was built, and that is no less true.
      assert.deepEqual(result.leftOut, []);

      const stopAt = custom("mine-1");
      yield* world.edit(mine, [addLast(stopAt, bracket.at(-1)!.featureId)]);
      const stopped = yield* world.rebuild();
      assert.deepInclude(stopped.stop, { featureId: stopAt.featureId, reason: "not-supported" });
      // The draft's own feature is not why the original has no shape.
      assert.deepEqual(stopped.originalStop, result.originalStop);
      assert.match(stopped.stop!.message, /does not rebuild the original part as Onshape does/);
      // People get this without what the engine said before it.
      assert.match(stopped.stop!.noShapeWhy!, /^This computer does not rebuild the original part/);
      assert.isNull(stopped.modelId);
      assert.deepEqual(changesOf(stopped), ["added Someone's feature"]);

      // One that fails by itself is told of, because the user can do something about it.
      const base = recorded.features.find(({ name }) => name === "Base")!;
      const nothing = decodeFeature({
        ...base,
        featureId: "mine-2",
        name: "Of nothing",
        parameters: base.parameters.map((one) =>
          one.parameterId === "entities" ? { ...one, queries: [] } : one,
        ),
      });
      yield* world.edit(mine, [addLast(nothing, bracket.at(-1)!.featureId)]);
      const failed = yield* world.rebuild();
      assert.deepInclude(failed.stop, { featureId: nothing.featureId, reason: "failed" });
      assert.notProperty(failed, "originalStop");
    }),
  ),
);

// The same edit must finish with and without preparation. Hold remaining
// preparation indefinitely and require the same process for both steps.
it.live.each(["stay", "close", "switch"])(
  "an edited preview at the worker memory limit, then %s",
  (leave) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const world = yield* startWorld([[mine, bracket]], { puppet: true });
        const file = world.worker;
        yield* world.onshapeHasText("", "retire");
        yield* world.edit(mine, [thickness("20 mm")]);
        const old = yield* world.watchForFile(".old");
        const first = leave === "switch" ? yield* world.watchForFile(".strict") : old;
        if (leave === "switch") yield* fs.writeFileString(file + ".pause", "");
        const view = yield* world.rebuilds
          .watch({ threadId: mine })
          .pipe(Stream.runDrain, Effect.forkScoped);
        // Switch during the strict check. Joining that revision must not
        // give the old drawing permission to prepare for the next robot.
        yield* first;
        const switching =
          leave === "switch"
            ? yield* Effect.forkScoped(world.rebuilds.releaseAssembly, { startImmediately: true })
            : null;
        const joined = yield* Effect.forkScoped(world.rebuild(), { startImmediately: true });
        if (switching) yield* fs.writeFileString(file + ".resume", "");
        if (switching) yield* old;
        if (leave === "close") yield* Fiber.interrupt(view);
        const priming = yield* world.watchForFile(".priming");
        yield* fs.writeFileString(file + ".finish", "");
        assert.strictEqual((yield* Fiber.join(joined)).draftRevision, 2);
        if (switching) yield* Fiber.join(switching);
        if (leave === "stay") {
          yield* priming.pipe(Effect.timeout("3 seconds"));
          assert.isTrue(yield* fs.exists(file + ".gone"));
        }
        yield* world.edit(mine, [thickness("25 mm")]);
        assert.strictEqual((yield* world.rebuild()).draftRevision, 3);
        if (leave === "stay") {
          const pid = yield* fs.readFileString(file + ".priming");
          assert.strictEqual(yield* fs.readFileString(file + ".next"), `${pid} ${pid} `);
        } else {
          assert.isFalse(yield* fs.exists(file + ".priming"));
        }
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

// Freeze both the worker timeout and the preview grace period. Only Send
// can preempt preparation and run the strict check of the shared base.
it.effect("headerForSend cuts short an assembly comparison even when a preview arrived first", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, bracket]], { puppet: true });
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      const file = yield* world.onshapeHasText("", "pending");
      const stuck = yield* world.watchForFile(".stuck");
      const warm = yield* Effect.forkScoped(
        world.rebuilds.preparePart({
          accountId: draft.manifest!.accountId,
          threadId: mine,
          source: draft.manifest!.source,
          features: draft.baseFeatures,
          featureStatuses: draft.manifest!.featureStatuses,
          variableTables: draft.variableTables,
          text: null,
          prime: false,
          shape: Effect.succeed("pending"),
        }),
      );
      yield* stuck;
      const waiting = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (span.name === "LocalBuilder.finishComparison")
            Deferred.doneUnsafe(waiting, Effect.void);
          return span;
        },
      });
      const preview = yield* Effect.forkScoped(world.rebuild().pipe(Effect.withTracer(tracer)));
      yield* Deferred.await(waiting);
      // The puppet's empty file has no header. What matters is which
      // request got through to the worker without advancing the clock.
      yield* world.rebuilds.headerForSend({ threadId: mine, draft }).pipe(Effect.ignore);
      assert.strictEqual(yield* world.timesCompared(file), 1);
      yield* Fiber.interrupt(warm);
      yield* Fiber.join(preview);
    }),
  ),
);

// The clean version still needs its stops and face names. It never needs a second
// partial drawing, and a sync must not leave an explicit caller with no result.
it.live(
  "prepares on selection, skips the partial drawing after sync and builds the next edit",
  () =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld([[mine, bracket]], { puppet: true });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* world.onshapeHasText("");
        const calls = fs.readFileString(path + ".parts");
        const waitForDraft = Effect.gen(function* () {
          const { revision } = yield* world.mirror.readDraft({ threadId: mine });
          return yield* world.until(mine, ({ result }) => result?.draftRevision === revision);
        });
        const prepared = yield* world.watchForFile(".prepared");
        const clean = yield* world.until(mine, (state) => state.rebuilding !== null);
        assert.notProperty(clean, "original");
        yield* waitForDraft;
        yield* prepared;
        assert.strictEqual(yield* calls, "w");
        yield* world.edit(mine, [thickness("20 mm")]);
        const rebuilding = yield* world.until(mine, (state) => state.rebuilding !== null);
        assert.propertyVal(rebuilding, "original", "incomplete");
        yield* waitForDraft;
        assert.strictEqual(yield* calls, "wd");
        const draft = yield* world.mirror.readDraft({ threadId: mine });
        yield* world.syncFeatures(mine, draft.workingFeatures);
        const { result } = yield* waitForDraft;
        assert.strictEqual(result?.stop?.reason, "differs-from-onshape");
        assert.strictEqual(yield* calls, "wd");
        yield* world.edit(mine, [thickness("25 mm")]);
        yield* waitForDraft;
        assert.strictEqual(yield* calls, "wdd");
      }),
    ),
);

it.live("a clean sync supplies fresh face names to a rebuild already waiting for the edit", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      yield* world.edit(mine, [thickness("20 mm")]);
      const saving = yield* Deferred.make<void>();
      world.beforeSave(Effect.andThen(Deferred.succeed(saving, undefined), Effect.never));
      const waiting = yield* Effect.forkScoped(world.rebuild());
      yield* Deferred.await(saving);
      world.beforeSave(Effect.void);
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      yield* world.syncFeatures(mine, draft.workingFeatures);
      const { revision } = yield* world.mirror.readDraft({ threadId: mine });
      yield* world.until(mine, ({ result }) => result?.draftRevision === revision);
      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result.draftRevision, revision);
      assert.isAbove(result.syncedFaces?.length ?? 0, 0);
    }),
  ),
);

it.live("W3 S1 a part that is not built here as a whole is shown part by part", () =>
  run(
    Effect.gen(function* () {
      // The same in Onshape as without it, so nothing but the feature itself is unknown.
      const unknown = decodeFeature({ ...custom("someones"), parameters: [] });
      const world = yield* startWorld([
        [mine, [...bracket, unknown]],
        [other, bracket],
      ]);
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      const as = world.saved.get(other)!.bytes;
      yield* world.edit(mine, [thickness("20 mm")]);
      // Send must not wait for a part-by-part drawing once the base is known to be unusable.
      const saving = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.afterSave(Effect.andThen(Deferred.succeed(saving, undefined), Deferred.await(release)));
      const drawing = yield* Effect.forkScoped(world.rebuild());
      yield* Deferred.await(saving);
      const { answer, compare } = yield* sendNow(world);
      yield* answer;
      assert.deepEqual(yield* compare().pipe(Effect.timeout("5 seconds")), {
        _tag: "not-compared",
        reason: "not-built-here",
      });
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(drawing);
      assert.isTrue(isResult(result));
      // It never passes for all of it: whoever needs a shape to rely on finds none.
      assert.isNull(result.modelId);
      assert.deepInclude(result.stop, { featureId: unknown.featureId, reason: "not-supported" });
      assert.strictEqual(result.originalStop?.featureId, unknown.featureId);
      assert.deepEqual(result.partly?.doubtful, []);
      assert.lengthOf(result.partly!.made, 1);
      assert.deepEqual(result.partly?.leftOut, []);
      assert.notStrictEqual(world.saved.get(mine)!.bytes, as);
      // Its file can be dropped, and is made again then.
      world.saved.delete(mine);
      assert.isDefined((yield* world.rebuild()).partly);
      assert.isTrue(world.saved.has(mine));
      // What the user adds and nobody here can build is said.
      yield* world.edit(mine, [addLast(custom("mine-1"), unknown.featureId)]);
      const { partly } = yield* world.rebuild();
      assert.deepEqual(
        partly?.leftOut.map(({ name, change }) => `${change} ${name}`),
        ["added Someone's feature"],
      );
    }),
  ),
);

it.live("W3 shows no solid for a part that Onshape has nothing to draw of", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      world.onshapeHasNone();
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, { reason: "differs-from-onshape" });
      // Only the reader knows what is shown instead: main's shape, the branch's or nothing.
      assert.notMatch(result.stop!.message, /So (you see|there is)/);
      assert.isNull(result.modelId);
    }),
  ),
);

it.live("W3 S2 a part started here has no shape in Onshape to compare with, and is shown", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, bracket]]);
      world.onshapeHasNone();
      assert.isNull((yield* world.rebuild()).modelId);
      yield* world.mirror.startPart({ threadId: mine }, "user");
      assert.deepInclude(yield* world.rebuild(), { features: [], stop: null, modelId: null });

      yield* world.edit(
        mine,
        plate.map((feature, at) => ({
          _tag: "add-feature",
          feature,
          afterFeatureId: plate[at - 1]?.featureId ?? null,
        })),
      );
      const result = yield* world.rebuild();
      assert.deepInclude(result, { stop: null, leftOut: [] });
      assert.isNotNull(result.modelId);
      assert.lengthOf(result.features, plate.length);
    }),
  ),
);

it.live("Y2 Y5 a part is not compared with another's shape, and needs none without a base", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const milestone = yield* world.keep("Start");
      world.onshapeIsOfAnother(true);
      const { stop, modelId } = yield* world.rebuild();
      assert.deepInclude(stop, { featureId: null, reason: "not-compared" });
      assert.isNull(modelId);
      assert.isNull((yield* world.rebuildMilestone(milestone)).modelId);
      world.onshapeIsOfAnother(false);
      assert.isNotNull((yield* world.rebuild()).modelId);
      assert.isNotNull((yield* world.rebuildMilestone(milestone)).modelId);

      // Started here and then linked to an empty Part Studio, which nothing was stored for.
      world.onshapeHasNone();
      yield* world.mirror.startPart({ threadId: mine }, "user");
      yield* world.edit(
        mine,
        plate.map((feature, at) => ({
          _tag: "add-feature",
          feature,
          afterFeatureId: plate[at - 1]?.featureId ?? null,
        })),
      );
      world.onshapeIsOfAnother(true);
      assert.isNotNull((yield* world.rebuild()).modelId);
    }),
  ),
);

it.live("X5 a rebuild that outlives its part leaves no shape to the next one", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, []]], { puppet: true });
      yield* world.mirror.startPart({ threadId: mine }, "user");
      yield* world.edit(mine, [{ _tag: "add-feature", feature: plate[0]!, afterFeatureId: null }]);
      const { revision } = yield* world.mirror.readDraft({ threadId: mine });
      // Neither part has a shape in Onshape, so that is the same before and after.
      world.beforeSave(
        world.mirror
          .startPart({ threadId: mine, discardRevision: revision }, "user")
          .pipe(Effect.orDie),
      );
      const result = yield* world.rebuild();
      assert.deepInclude(result, { draftRevision: revision, modelId: null });
      assert.isFalse(world.saved.has(mine));
    }),
  ),
);

it.live("W3 the same shape as Onshape's passes, and the edited one is shown", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, bracket],
      ]);
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      yield* world.edit(mine, [thickness("20 mm")]);
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));
      assert.isNotNull(result.modelId);
    }),
  ),
);

it.live(
  "W5 U3 a newer edit takes the place of an older rebuild, also for whoever waits for it",
  () =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld();
        const seen: Array<number> = [];
        yield* world.rebuilds.watch({ threadId: mine }).pipe(
          Stream.runForEach(({ result }) =>
            Effect.sync(() => void (result && seen.push(result.draftRevision))),
          ),
          Effect.forkScoped,
        );
        const waiting = yield* Effect.forkScoped(world.rebuild());
        yield* world.until(mine, ({ rebuilding }) => rebuilding !== null);
        yield* world.edit(mine, [thickness("20 mm")]);
        yield* world.edit(mine, [thickness("25 mm")]);
        const { revision } = yield* world.mirror.readDraft({ threadId: mine });
        assert.strictEqual((yield* world.rebuild()).draftRevision, revision);
        assert.isAtMost((yield* Fiber.join(waiting)).draftRevision, revision);
        assert.strictEqual(world.saved.get(mine)!.revision, revision);
        assert.deepEqual(
          seen,
          seen.toSorted((a, b) => a - b),
        );
      }),
    ),
);

it.live("W8 two threads at once each get their own shape", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      const results = yield* Effect.all([world.rebuild(mine), world.rebuild(other)], {
        concurrency: 2,
      });
      assert.deepEqual(
        results.map(({ features }) => features.length),
        [bracket.length, plate.length],
      );
      const [first, second] = [world.saved.get(mine)!.bytes, world.saved.get(other)!.bytes];
      yield* world.edit(mine, [thickness("20 mm")]);
      yield* world.rebuild(mine);
      yield* world.edit(mine, [thickness("12 mm")]);
      yield* world.rebuild(mine);
      assert.strictEqual(world.saved.get(mine)!.bytes, first);
      assert.strictEqual(world.saved.get(other)!.bytes, second);
    }),
  ),
);

it.live("P1 S2 a feature that never ends is named, and what comes before it is shown", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      const stuck = custom("mine-1");
      yield* world.edit(mine, [addLast(stuck, plate.at(-1)!.featureId)]);
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, { featureId: stuck.featureId, reason: "out-of-time" });
      assert.isNotNull(result.modelId);
      assert.deepEqual(changesOf(result), ["added Someone's feature"]);
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: stuck.featureId }]);
      assert.isNull((yield* world.rebuild()).stop);
    }),
  ),
);

it.live("U2 S5 listening works before there is a copy, and an empty part is no failure", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, plate],
        [empty, []],
      ]);
      const nobody = ThreadId.make("no copy yet");
      assert.deepEqual(yield* world.until(nobody, () => true), { rebuilding: null, result: null });
      const later = yield* Effect.forkScoped(world.until(nobody, ({ result }) => result !== null));
      yield* world.importInto(nobody, 0);
      const { result } = yield* Fiber.join(later);
      assert.isNull(result!.stop);
      assert.isNotNull(result!.modelId);

      assert.deepInclude(yield* world.rebuild(empty), {
        features: [],
        stop: null,
        leftOut: [],
        modelId: null,
      });
    }),
  ),
);

it.live("R1 R2 R6 lists the parts that the draft adds, with what to save for a new name", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [empty, []],
      ]);
      // Onshape's own part is not the draft's.
      yield* world.edit(mine, [thickness("20 mm")]);
      assert.isUndefined((yield* world.rebuild()).ownParts);

      const base = bracket.findIndex(({ name }) => name === "Base");
      const { featureId } = bracket[base]!;
      yield* world.edit(
        empty,
        bracket.slice(0, base + 1).map((feature, at) => ({
          _tag: "add-feature",
          feature,
          afterFeatureId: bracket[at - 1]?.featureId ?? null,
        })),
      );
      const [part, ...others] = (yield* world.rebuild(empty)).ownParts ?? [];
      assert.deepEqual(others, []);
      const { label, ...where } = part!;
      assert.isNotEmpty(label);
      assert.deepEqual(Object.keys(where).toSorted(), ["given", "madeBy", "nth"]);
      assert.strictEqual(where.madeBy, featureId);

      const name = Effect.fn(function* (look: CadPartLook) {
        const { revision } = yield* world.mirror.readDraft({ threadId: empty });
        const input = { threadId: empty, revision, operations: [], partLooks: [look] };
        yield* world.mirror.updateDraft(input, "user");
        return (yield* world.rebuild(empty)).ownParts;
      });
      const gusset = { ...where, name: "Gusset", color: [1, 2, 3] } as const;
      assert.deepEqual(yield* name(gusset), [{ label: "Gusset", ...where, look: gusset }]);
      const sent = yield* world.mirror.readDraft({ threadId: empty });
      // One that has lost its part says nothing about the one that is there.
      const lost = { ...gusset, given: { count: 1, min: [9, 9, 9], max: [10, 10, 10] } } as const;
      assert.deepEqual(yield* name(lost), [part!]);
      // A later edit can even remove the body while its earlier name is queued.
      yield* world.edit(empty, [{ _tag: "delete-feature", featureId }]);
      assert.isUndefined((yield* world.rebuild(empty)).ownParts);
      const header = yield* world.rebuilds.headerForSend({ threadId: empty, draft: sent });
      assert.lengthOf(header!.parts, 1);
      assert.isUndefined((yield* world.rebuild(empty)).ownParts);
    }),
  ),
);

it.live("W5 another part's result is gone as soon as the draft has a new base", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      yield* world.rebuild();
      const states: Array<CadLocalRebuild> = [];
      yield* world.rebuilds.watch({ threadId: mine }).pipe(
        Stream.runForEach((state) => Effect.sync(() => void states.push(state))),
        Effect.forkScoped,
      );
      yield* world.importInto(mine, 1);
      yield* world.until(mine, ({ result }) => result?.features.length === plate.length);
      const first = states.findIndex(({ result }) => result === null);
      assert.isAtLeast(first, 1);
      assert.isTrue(
        states.slice(first).every(({ result }) => result?.features.length !== bracket.length),
      );
    }),
  ),
);

/** The bracket with the hole an agent made, as Onshape lists it after a merge: references without text. */
const withHole = Schema.decodeSync(Schema.Array(OnshapeFeature))([
  ...agentHole.start,
  ...agentHole.added,
]);
const holePoint = withHole.find(({ name }) => name === "Side hole point")!;
const word = (identifier: string) => ({ btType: "BTPIdentifier-8", identifier });
const variable = (identifier: string) => ({
  btType: "BTPExpressionVarReference-245",
  name: { btType: "BTPName-261", identifier: word(identifier) },
});
const quoted = (value: string) => ({ btType: "BTPLiteralString-259", text: `"${value}"` });
/** That sketch as FeatureScript, as far as anything here reads it. */
const textOf = (query: string) =>
  JSON.stringify({
    btType: "BTPStatementAssignment-1",
    lvalue: {
      btType: "BTPLValueAccess-1",
      base: variable("features"),
      accessor: word(holePoint.featureId),
    },
    rvalue: [
      { btType: "BTPStatementCompressedQuery-1237", query: `Q=${query};` },
      ...["alignBore", "boreOffset"].map((constraint) => ({
        btType: "BTPExpressionCall-240",
        functionExpression: variable("skConstraint"),
        arguments: [
          variable("sketch"),
          quoted(constraint),
          {
            btType: "BTPLiteralMap-256",
            entries: [
              {
                btType: "BTPLiteralMapEntry-257",
                key: quoted("externalSecond"),
                value: variable("Q"),
              },
            ],
          },
        ],
      })),
    ],
  });
const borePoint = `qBodyType(qCreatedBy(makeId("${named("Bore point").featureId}"), EntityType.VERTEX), BodyType.POINT)`;

it.live("W6 a sketch that Onshape lists without text is built with it, and stops without", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withHole]]);
      const without = yield* world.rebuild();
      assert.strictEqual(without.stop?.featureId, holePoint.featureId);

      yield* world.haveText(textOf(borePoint));
      yield* world.edit(mine, [thickness("20 mm")]);
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));

      // Pointed at something else by id: the text still says what it was before.
      const moved = decodeFeatureText(JSON.stringify(holePoint).replaceAll('["IR"]', '["JXK"]'));
      yield* world.edit(mine, [{ _tag: "update-feature", feature: moved }]);
      const changed = yield* world.rebuild();
      assert.deepInclude(changed.stop, {
        featureId: holePoint.featureId,
        reason: "not-supported",
      });
    }),
  ),
);

it.live("W6 text that cannot be read counts as none", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withHole]]);
      yield* world.haveText("<html>");
      const result = yield* world.rebuild();
      assert.strictEqual(result.stop?.featureId, holePoint.featureId);
      // Without a change it is Onshape's own shape, and nothing in it is from here.
      assert.isNull(result.modelId);
      assert.deepInclude(result.partly, { made: [], doubtful: [], leftOut: [] });
    }),
  ),
);

// Two failed trial drawings must not suppress the next real partial build on the same base.
it.live("failed size picks do not exhaust the live drawing retries", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        puppet: true,
        atEnd: true,
        variableTables: [studioTable(width, thk)],
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* world.onshapeHasText("");
      yield* world.rebuild();
      const before = yield* fs.readFileString(path + ".parts");
      const draft = yield* world.mirror.readDraft({ threadId: mine });
      yield* fs.writeFileString(world.worker + ".failPick", "");
      for (const expression of ["60 mm", "70 mm"]) {
        assert.isNull(
          yield* world.rebuilds.checkSizesForPick(mine, {
            ...draft,
            variableChanges: [{ elementId: SIZES, name: "width", expression }],
          }),
        );
      }
      const failed = yield* fs.readFileString(path + ".parts");
      assert.isAtLeast(failed.length, before.length + 2);
      yield* fs.remove(world.worker + ".failPick");
      yield* setValues(world, { width: "90 mm" });
      yield* world.rebuild();
      assert.strictEqual(yield* fs.readFileString(path + ".parts"), failed + "d");
    }),
  ),
);

it.live("W3 a crash during the comparison does not let a wrong shape through", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      yield* world.onshapeHasText("early");
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, { reason: "differs-from-onshape" });
      assert.isNull(result.modelId);
    }),
  ),
);

it.live.each([
  "drawn early",
  "early drawn",
  "early early",
  "loading loading",
  "loading early",
  "late",
])("W3 a worker that ends early (%s) shows nothing, and it is tried again", (crashes) =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      yield* world.onshapeHasText(crashes);
      const failed = yield* world.rebuild();
      assert.deepInclude(failed.stop, { featureId: null, reason: "not-compared" });
      assert.isNull(failed.modelId);

      yield* world.edit(mine, [thickness("20 mm")]);
      assert.deepInclude((yield* world.rebuild()).stop, { reason: "differs-from-onshape" });
    }),
  ),
);

it.live.each(["early early", "loading loading"])(
  "W3 after a crash by chance (%s), a draft that stops later shows nothing unchecked either",
  (crashes) =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld([[mine, plate]], { puppet: true });
        yield* world.onshapeHasText(crashes);
        yield* world.edit(mine, [addLast(custom("stuck"), plate.at(-1)!.featureId)]);
        const early = yield* world.rebuild();
        assert.deepInclude(early.stop, { featureId: OnshapeFeatureId.make("stuck") });
        assert.isNull(early.modelId);

        yield* world.edit(mine, [thickness("20 mm")]);
        const compared = yield* world.rebuild();
        assert.match(compared.stop!.message, /does not rebuild the original part as Onshape does/);
        assert.isNull(compared.modelId);
      }),
    ),
);

it.live(
  "P1 S2 W3 a part whose own feature never ends shows no shape, and is not tried in vain",
  () =>
    run(
      Effect.gen(function* () {
        const stuck = custom("stuck");
        const world = yield* startWorld([[mine, [...plate, stuck]]], { puppet: true });
        const file = yield* world.onshapeHasText("");
        for (const [size, isInVain] of [
          ["20 mm", false],
          ["25 mm", true],
          ["30 mm", true],
        ] as const) {
          yield* world.edit(mine, [thickness(size)]);
          const { stop, originalStop, modelId, leftOut } = yield* world.rebuild();
          assert.strictEqual(originalStop?.featureId, isInVain ? stuck.featureId : undefined);
          // It says what happened there, and not only that nothing could be compared.
          if (isInVain)
            assert.match(originalStop!.message, /^This took too long .* could not rebuild/);
          assert.deepInclude(stop, { featureId: stuck.featureId, reason: "out-of-time" });
          assert.match(stop!.message, /could not rebuild the original part completely/);
          // What was built is still said, without a shape of it.
          assert.deepInclude({ modelId, leftOut }, { modelId: null, leftOut: [] });
        }
        // Once more, because the first could have been chance.
        assert.strictEqual(yield* world.timesCompared(file), 2);

        // Neither an edit that cures it nor its end makes the part itself comparable.
        const cures: ReadonlyArray<CadOperation> = [
          thickness("21 mm"),
          { _tag: "delete-feature", featureId: stuck.featureId },
        ];
        for (const cure of cures) {
          yield* world.edit(mine, [cure]);
          const { stop, modelId } = yield* world.rebuild();
          assert.deepInclude(stop, { featureId: null, reason: "not-compared" });
          assert.isNull(modelId);
        }
        // Their own trouble says nothing about the part without them.
        assert.strictEqual(yield* world.timesCompared(file), 2);
      }),
    ),
);

it.live("W3 a part that could not be compared for lack of text is compared once it has it", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, withHole],
        [other, plate],
      ]);
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      const early = yield* world.rebuild();
      assert.deepInclude(early.stop, { featureId: holePoint.featureId });
      assert.isNull(early.modelId);

      yield* world.haveText(textOf(borePoint));
      yield* world.edit(mine, [thickness("20 mm")]);
      const rebuilding = yield* world.until(mine, (state) => state.rebuilding !== null);
      assert.propertyVal(rebuilding, "original", "unknown");
      assert.deepInclude((yield* world.rebuild()).stop, { reason: "differs-from-onshape" });
    }),
  ),
);

it.live("W6 text is not used for a reference whose first ids came from the user", () =>
  run(
    Effect.gen(function* () {
      const withoutIds = decodeFeatureText(JSON.stringify(holePoint).replaceAll('["IR"]', "[]"));
      const list = withHole.map((feature) => (feature === holePoint ? withoutIds : feature));
      const world = yield* startWorld([[mine, list]]);
      yield* world.haveText(textOf(borePoint));
      assert.isNull((yield* world.rebuild()).stop);
      const pointed = decodeFeatureText(JSON.stringify(holePoint).replaceAll('["IR"]', '["JXK"]'));
      yield* world.edit(mine, [{ _tag: "update-feature", feature: pointed }]);
      assert.deepInclude((yield* world.rebuild()).stop, { featureId: holePoint.featureId });
    }),
  ),
);

it.live("W5 an older rebuild has ended before anyone hears of the newer one", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld(
        [
          [mine, bracket],
          [other, plate],
        ],
        { puppet: true },
      );
      const heard: Array<string> = [];
      const saving = yield* Deferred.make<void>();
      world.beforeSave(
        Deferred.succeed(saving, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(() => void heard.push("the older one ended"))),
        ),
      );
      const waiting = yield* Effect.forkScoped(world.rebuild());
      yield* Deferred.await(saving);
      world.beforeSave(Effect.void);
      yield* world.rebuilds.watch({ threadId: mine }).pipe(
        Stream.runForEach(({ rebuilding, result }) =>
          Effect.sync(
            () => void heard.push(`building ${rebuilding}, has ${result?.draftRevision}`),
          ),
        ),
        Effect.forkScoped,
      );
      yield* world.importInto(mine, 1);
      const { draftRevision } = yield* world.rebuild();
      assert.strictEqual((yield* Fiber.join(waiting)).draftRevision, draftRevision);
      yield* world.until(mine, ({ rebuilding }) => rebuilding === null);
      const ended = heard.indexOf("the older one ended");
      const newer = heard.findIndex((line) => line.startsWith(`building ${draftRevision}`));
      assert.isTrue(ended !== -1 && ended < newer, heard.join(" / "));
      assert.notInclude(heard.join(), "has 1");
    }),
  ),
);

it.live(
  "U1 U4 a disk in the way does not stop the server, and a rebuild works once it is gone",
  () =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld([[mine, plate]], { puppet: true, brokenState: true });
        const failed = yield* Effect.flip(world.rebuild());
        assert.deepInclude(failed, { _tag: "CadRequestError", reason: "storage-failed" });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.remove(path.join(world.stateDir, "userdata", "cad"));
        assert.isNull((yield* world.rebuild()).stop);
      }),
    ),
);

it.live("W3 a new model from Onshape under the same features is compared again", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
        [empty, bracket],
      ]);
      yield* world.rebuild(empty);
      yield* world.rebuild(other);
      yield* world.onshapeHas(empty);
      assert.isNull((yield* world.rebuild()).stop);

      // Also for a draft that is as it was, after an import that failed once it had the model.
      yield* world.onshapeHas(other);
      const changed = yield* world.rebuild();
      assert.deepInclude(changed.stop, { reason: "differs-from-onshape" });
      assert.isNull(changed.modelId);
      assert.isFalse(world.saved.has(mine));
    }),
  ),
);

it.live("W3 a comparison counts only for what Onshape said of each feature then", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      const file = yield* world.onshapeHasText("");
      yield* world.rebuild();
      yield* world.rebuild();
      assert.strictEqual(yield* world.timesCompared(file), 1);
      world.onshapeFailsAt(plate.at(-1)!.featureId);
      yield* world.rebuild();
      assert.strictEqual(yield* world.timesCompared(file), 2);
    }),
  ),
);

it.live("W3 S2 a shape that was dropped from the disk is not said to be there", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      assert.isNotNull((yield* world.rebuild()).modelId);
      world.saved.delete(mine);
      assert.isNotNull((yield* world.rebuild()).modelId);
      assert.isTrue(world.saved.has(mine));
    }),
  ),
);

it.live("W3 shows nothing when the comparison itself fails, and tries it again", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, bracket],
      ]);
      yield* world.rebuild(other);
      const fs = yield* FileSystem.FileSystem;
      const file = yield* world.onshapeHasText("not a model");
      const failed = yield* world.rebuild();
      assert.deepInclude(failed.stop, { featureId: null, reason: "not-compared" });
      // The next one may have a shape.
      assert.notProperty(failed, "originalStop");
      assert.isNull(failed.modelId);

      yield* fs.writeFile(file, Buffer.from(world.saved.get(other)!.bytes, "base64"));
      yield* world.edit(mine, [thickness("20 mm")]);
      assert.isNull((yield* world.rebuild()).stop);
    }),
  ),
);

// Milestones, by the failures S1 to S13 in the lane's list.

it.live("S1 a milestone is built as it was, and the draft keeps its own shape", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      yield* world.edit(mine, [thickness("20 mm")]);
      yield* world.rebuild();
      const then = world.saved.get(mine)!;
      const milestone = yield* world.keep("Thick");
      yield* world.edit(mine, [thickness("25 mm")]);
      const draft = yield* world.rebuild();
      const now = world.saved.get(mine)!;
      assert.notStrictEqual(now.bytes, then.bytes);

      const result = yield* world.rebuildMilestone(milestone);
      assert.deepInclude(result, { stop: null, leftOut: [] });
      assert.strictEqual(result.draftRevision, milestone.draftRevision);
      const { milestoneId, bytes } = world.savedMilestones.get(mine)!;
      assert.strictEqual(milestoneId, milestone.milestoneId);
      assert.strictEqual(result.modelId, world.savedMilestones.get(mine)!.modelId);
      assert.strictEqual(bytes, then.bytes);
      assert.strictEqual(world.saved.get(mine), now);
      assert.deepEqual(yield* world.rebuild(), draft);
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

it.live("S2 a milestone of a part that differs from Onshape's shows no shape", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      const milestone = yield* world.keep("Start");
      assert.isNotNull((yield* world.rebuildMilestone(milestone)).modelId);
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      const result = yield* world.rebuildMilestone(milestone);
      assert.deepInclude(result.stop, { reason: "differs-from-onshape" });
      assert.isNull(result.modelId);
      assert.isFalse(world.savedMilestones.has(mine));
    }),
  ),
);

it.live("S2 S12 a milestone of an older base shows no shape, also when it gets old meanwhile", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      const milestone = yield* world.keep("Start");
      // Another part is opened just before the shape of this one is stored.
      let opened = 0;
      const open = Effect.suspend(() => world.importInto(mine, ++opened)).pipe(Effect.orDie);
      world.aroundMilestone(open, Effect.void);
      const result = yield* world.rebuildMilestone(milestone);
      assert.strictEqual(opened, 1);
      assert.lengthOf(world.milestoneSaves, 0);
      assert.deepInclude(result.stop, { featureId: null, reason: "not-compared" });
      assert.isNull(result.modelId);
      assert.isFalse(world.savedMilestones.has(mine));
      assert.isTrue(result.features.every(({ status }) => status === "NOT_BUILT"));
      assert.lengthOf(result.features, bracket.length);
      assert.deepEqual(yield* world.rebuildMilestone(milestone), result);
    }),
  ),
);

it.live("shows a milestone from before a sync as it was, and builds nothing for it", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      const [seen, unseen] = [yield* world.keep("Seen"), yield* world.keep("Not seen")];
      const built = yield* world.rebuildMilestone(seen);
      assert.isNotNull(built.modelId);
      // N3: the draft's own can stand for this state later too, with all that was said of it.
      assert.deepEqual(yield* world.rebuild(), world.saidOfDraft.get(mine));
      // Its draft is of another base from now on. The store keeps the shapes, as after a sync.
      yield* world.importInto(mine, 1);
      const saves = world.milestoneSaves.length;
      assert.deepEqual(yield* world.rebuildMilestone(seen), built);
      const { modelId, stop } = yield* world.rebuildMilestone(unseen);
      assert.isNull(modelId);
      assert.deepInclude(stop, { featureId: null, reason: "not-compared" });
      assert.lengthOf(world.milestoneSaves, saves);
      // One of another draft is of what the same message stood for earlier.
      const { shape, ...keep } = world.kept.get(seen.milestoneId)!;
      const earlier = { ...built, draftRevision: built.draftRevision + 1 };
      world.kept.set(seen.milestoneId, { ...keep, shape, result: earlier });
      assert.isNull((yield* world.rebuildMilestone(seen)).modelId);
      // A sync right after a shape was stored leaves it to look at.
      const late = yield* world.keep("Late");
      world.aroundMilestone(Effect.void, world.importInto(mine, 0).pipe(Effect.orDie));
      assert.isNotNull((yield* world.rebuildMilestone(late)).modelId);
      assert.isTrue(world.kept.has(late.milestoneId));
    }),
  ),
);

it.live("leaves a milestone the shape it had when a rebuild fails after a sync", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, []],
        [other, plate],
      ]);
      const milestone = yield* world.keep("Empty");
      const { milestoneId, draftRevision } = milestone;
      // An older engine got a shape from it, and this one does not.
      const modelId = "a".repeat(64);
      const feature = { status: "OK", message: null, parameterId: null } as const;
      const features = [{ ...feature, featureId: plate[0]!.featureId }];
      const old = { draftRevision, features, stop: null, leftOut: [], modelId };
      const shape = { milestoneId, modelId, bytes: "" };
      world.kept.set(milestoneId, { madeOf: "an older engine", result: old, shape });
      world.aroundMilestone(world.importInto(mine, 1).pipe(Effect.orDie), Effect.void);
      assert.deepEqual(yield* world.rebuildMilestone(milestone), old);
    }),
  ),
);

it.live(
  "S4 a milestone whose shape a sync dropped is built again before it is said to be there",
  () =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld();
        const milestone = yield* world.keep("Start");
        // The same model stored again takes this one along, and nothing else tells of it.
        let drops = 0;
        world.afterSave(
          Effect.sync(() => {
            if (++drops === 1) world.dropMilestones();
          }),
        );
        assert.isNotNull((yield* world.rebuildMilestone(milestone)).modelId);
        assert.isTrue(world.savedMilestones.has(mine));
        assert.strictEqual(drops, 2);

        // As in a thread that was deleted: nothing stored for it stays.
        world.dropMilestones();
        world.afterSave(Effect.sync(world.dropMilestones));
        const failed = yield* Effect.flip(world.rebuildMilestone(milestone));
        assert.deepInclude(failed, { _tag: "CadRequestError", reason: "storage-failed" });
      }),
    ),
);

it.live("S5 leaving a milestone ends its rebuild, and the draft's goes on", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      const stuck = custom("stuck");
      yield* world.edit(mine, [addLast(stuck, plate.at(-1)!.featureId)]);
      const milestone = yield* world.keep("Stuck");
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: stuck.featureId }]);
      const isStuck = yield* world.watchForFile(".stuck");
      const looking = yield* Effect.forkScoped(world.rebuildMilestone(milestone));
      yield* isStuck;
      const draft = yield* Effect.forkScoped(world.rebuild());
      yield* world.until(mine, ({ rebuilding }) => rebuilding !== null);
      yield* Fiber.interrupt(looking);
      assert.isFalse(world.savedMilestones.has(mine));
      assert.isNotNull((yield* Fiber.join(draft)).modelId);
      // Asked again, it still says what stops it.
      const again = yield* world.rebuildMilestone(milestone);
      assert.deepInclude(again.stop, { featureId: stuck.featureId, reason: "out-of-time" });
      // K3: what the clock cut short can get further the next time.
      assert.isNotNull(again.modelId);
      assert.strictEqual(world.kept.size, 0);
    }),
  ),
);

it.live("K1 K4 a milestone's shape is built once, whichever others were looked at since", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const thin = yield* world.keep("Thin");
      yield* world.edit(mine, [thickness("20 mm")]);
      const thick = yield* world.keep("Thick");
      const first = yield* world.rebuildMilestone(thin);
      const thinShape = world.savedMilestones.get(mine);
      const second = yield* world.rebuildMilestone(thick);
      assert.notStrictEqual(first.modelId, second.modelId);
      assert.deepEqual(world.milestoneSaves, [thin.milestoneId, thick.milestoneId]);

      assert.deepEqual(yield* world.rebuildMilestone(thin), first);
      assert.strictEqual(world.savedMilestones.get(mine), thinShape);
      assert.deepEqual(yield* world.rebuildMilestone(thick), second);
      assert.lengthOf(world.milestoneSaves, 2);

      // As another Weaver could have written it.
      const { milestoneId } = thin;
      world.kept.set(milestoneId, { ...world.kept.get(milestoneId)!, result: { shape: "old" } });
      assert.deepEqual(yield* world.rebuildMilestone(thin), first);
      assert.lengthOf(world.milestoneSaves, 3);
    }),
  ),
);

it.live("K2 a kept shape is not said to be there when a sync drops it meanwhile", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const milestone = yield* world.keep("Start");
      const first = yield* world.rebuildMilestone(milestone);
      world.afterKept(Effect.sync(world.dropMilestones));
      assert.deepEqual(yield* world.rebuildMilestone(milestone), first);
      // Built again, because what was found is gone by the time it would be shown.
      assert.lengthOf(world.milestoneSaves, 2);
      assert.isTrue(world.savedMilestones.has(mine));
    }),
  ),
);

it.live("K5 another worker, library or kernel is another engine", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cad-engine-" });
    const dist = path.join(folder, "app", "dist");
    const library = path.join(dist, "std");
    const kernel = path.join(folder, "node_modules", "replicad-opencascadejs", "dist");
    yield* fs.makeDirectory(library, { recursive: true });
    yield* fs.makeDirectory(kernel, { recursive: true });
    const worker = path.join(dist, "worker.mjs");
    const files = [worker, path.join(library, "extrude.fs"), path.join(kernel, "kernel.wasm")];
    for (const file of files) yield* fs.writeFileString(file, "1");
    const name = engineIdOf({ worker, library });
    const names = [yield* name];
    assert.strictEqual(yield* name, names[0]);
    for (const file of files) {
      yield* fs.writeFileString(file, "2");
      names.push(yield* name);
    }
    yield* fs.writeFileString(path.join(library, "fillet.fs"), "1");
    names.push(yield* name);
    assert.strictEqual(new Set(names).size, names.length);
    yield* fs.remove(kernel, { recursive: true });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(name)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** The bracket as someone draws it who keeps its sizes in a Variable Studio. */
const withoutSizes = bracket.filter(({ featureType }) => featureType !== "assignVariable");
const SIZES = OnshapeElementId.make("a".repeat(24));
type Row = readonly [name: string, expression: string | null, value: string | null];
const tableOf = (
  variableStudioReference: TestTable["variableStudioReference"],
  rows: ReadonlyArray<Row>,
) => ({
  variableStudioReference,
  variables: rows.map(([name, expression, value]) => ({
    name,
    type: "LENGTH",
    expression,
    value,
    description: "",
  })),
});
/** A Variable Studio the part uses, as Onshape lists it. */
const studioTable = (...rows: ReadonlyArray<Row>) => tableOf({ referenceElementId: SIZES }, rows);
/** The part's own variables, which come last. */
const ownTable = (...rows: ReadonlyArray<Row>) => tableOf(null, rows);
const width = ["width", "80 mm", "0.08 meter"] as const;
const thk = ["thk", "#width * 0.15", "0.012 meter"] as const;
const thicker = [studioTable(width, ["thk", "20 mm", "0.02 meter"]), ownTable()];

it.live("T1 T5 T7 a part with its sizes in a Variable Studio is built like one with its own", () =>
  run(
    Effect.gen(function* () {
      const own = yield* startWorld();
      yield* own.rebuild();
      // `#gone` is not inserted into this part, so only the finished value can be used.
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, ["thk", "#gone / 2", "0.012 meter"]), ownTable()],
      });
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));
      assert.deepEqual(
        result.features.map(({ featureId }) => featureId),
        withoutSizes.map(({ featureId }) => featureId),
      );
      assert.strictEqual(world.saved.get(mine)!.bytes, own.saved.get(mine)!.bytes);
    }),
  ),
);

/** What a part lists of a Variable Studio with another one inside. That one's rows have no expression. */
const OUTER = "b".repeat(24);
const outerTable = (...rows: ReadonlyArray<Row>): TestTable => ({
  ...tableOf({ referenceElementId: OUTER }, rows),
  hasInside: true,
});

it.live(
  "T9 a size without an expression is built with its value, and one without a value stops",
  () =>
    run(
      Effect.gen(function* () {
        const own = yield* startWorld();
        yield* own.rebuild();
        const known = [width[0], null, width[2]] as const;
        const world = yield* startWorld([[mine, withoutSizes]], {
          variableTables: [outerTable(known, ["thk", null, thk[2]]), ownTable()],
        });
        assert.isNull((yield* world.rebuild()).stop);
        assert.strictEqual(world.saved.get(mine)!.bytes, own.saved.get(mine)!.bytes);

        yield* world.syncTables(mine, [outerTable(known, ["thk", null, null]), ownTable()]);
        const { stop } = yield* world.rebuild();
        const user = withoutSizes.find(({ name }) => name === "Base")!;
        assert.strictEqual(stop?.featureId, user.featureId);
        assert.include(
          stop!.message,
          "cannot read the value of #thk, which comes from a Variable Studio",
        );
      }),
    ),
);

it.live.each<readonly [string, ReadonlyArray<Row>]>([
  [
    "whose rows it has",
    [
      [width[0], null, width[2]],
      ["thk", "#width * 0.15", "0.012 meter"],
    ],
  ],
  ["that is not listed", [["thk", "#width * 0.15", "0.012 meter"]]],
  ["further inside, whose formula nobody sees", [["thk", null, "0.012 meter"]]],
  ["with a name in another language", [["thk", "#größe * 0.15", "0.012 meter"]]],
])("T10 no old value is built when a new one may reach it through a table %s", ([, listed]) =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width), outerTable(...listed), ownTable()],
      });
      assert.isNull((yield* world.rebuild()).stop);
      yield* setValues(world, { width: "90 mm" });
      const { stop, modelId } = yield* world.rebuild();
      assert.match(stop?.message ?? "", /^#(thk|width) may change with the new values/);
      assert.isNull(modelId);
    }),
  ),
);

it.live("T10 a plain size in such a table is certain, and is still built", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [
          studioTable(width),
          outerTable(["base", "12 mm", "0.012 meter"], ["thk", "#base", "0.012 meter"]),
          ownTable(),
        ],
      });
      yield* setValues(world, { width: "90 mm" });
      assert.isNull((yield* world.rebuild()).stop);
    }),
  ),
);

it.live(
  "T2 T8 the part's own variable feature wins over a table, and the last table over others",
  () =>
    run(
      Effect.gen(function* () {
        const own = yield* startWorld();
        yield* own.rebuild();
        const wrong = ["thk", "50 mm", "0.05 meter"] as const;
        const overridden = yield* startWorld([[mine, bracket]], {
          variableTables: [studioTable(width, wrong), ownTable(width, thk)],
        });
        yield* overridden.rebuild();
        assert.strictEqual(overridden.saved.get(mine)!.bytes, own.saved.get(mine)!.bytes);

        const twice = yield* startWorld([[mine, withoutSizes]], {
          variableTables: [studioTable(width, wrong), studioTable(thk), ownTable()],
        });
        yield* twice.rebuild();
        assert.strictEqual(twice.saved.get(mine)!.bytes, own.saved.get(mine)!.bytes);
      }),
    ),
);

it.live(
  "T3 T5 the part's own variables count from their feature on, and a stop names a feature",
  () =>
    run(
      Effect.gen(function* () {
        const [first, ...others] = withoutSizes;
        const late = [first!, ...bracket.slice(0, 2), ...others];
        const world = yield* startWorld([[mine, late]], {
          variableTables: [ownTable(width, thk)],
        });
        const result = yield* world.rebuild();
        assert.strictEqual(result.stop?.featureId, first!.featureId);
        assert.isNull(result.modelId);
      }),
    ),
);

it.live("T4 a sync that changes only the table is built with the new values", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, thk), ownTable()],
      });
      yield* world.rebuild();
      yield* world.syncTables(mine, thicker);
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));

      const own = yield* startWorld();
      yield* own.edit(mine, [thickness("20 mm")]);
      yield* own.rebuild();
      assert.strictEqual(world.saved.get(mine)!.bytes, own.saved.get(mine)!.bytes);
    }),
  ),
);

it.live("T5 no feature's id or variable's name gets in the way of the table", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, thk, ["bad-name", "1 mm", "0.001 meter"]), ownTable()],
      });
      const last = withoutSizes.at(-1)!;
      const featureIds = ["Variable_Studio_row_0", "VariableStudioRow0", "VariableStudioRow_0"];
      yield* world.edit(mine, [
        { _tag: "delete-feature", featureId: last.featureId },
        ...featureIds.map((featureId) =>
          addLast(
            decodeFeature({ ...bracket[0]!, featureId, name: featureId }),
            withoutSizes.at(-2)!.featureId,
          ),
        ),
      ]);
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));
      assert.isNotNull(result.modelId);
    }),
  ),
);

it.live("T6 a table is not blamed for a mistake in a feature", () =>
  run(
    Effect.gen(function* () {
      const list = "[ 1 , 2 ]";
      const world = yield* startWorld([[mine, bracket]], {
        variableTables: [studioTable(["depth", list, list]), ownTable(width, thk)],
      });
      yield* world.edit(mine, [thickness("depth")]);
      const { stop } = yield* world.rebuild();
      assert.strictEqual(stop?.featureId, bracket[1]!.featureId);
      assert.notMatch(stop!.message, /Variable Studio/);
    }),
  ),
);

it.live("T4 new values are compared again with the same shape of Onshape's", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, thk), ownTable()],
      });
      yield* world.rebuild();
      yield* world.onshapeHas(mine);
      assert.isNull((yield* world.rebuild()).stop);
      yield* world.syncTables(mine, thicker);
      const result = yield* world.rebuild();
      assert.deepInclude(result.stop, { reason: "differs-from-onshape" });
      assert.isNull(result.modelId);
    }),
  ),
);

it.live("T4 a shape of the old values is not kept when the table changes while it is saved", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, []]], {
        variableTables: [studioTable(width, thk), ownTable()],
      });
      // Nothing in Onshape's shape can tell the two apart.
      world.onshapeHasNone();
      yield* world.edit(
        mine,
        withoutSizes.map((feature, index) => ({
          _tag: "add-feature" as const,
          feature,
          afterFeatureId: withoutSizes[index - 1]?.featureId ?? null,
        })),
      );
      world.afterSave(world.syncTables(mine, thicker).pipe(Effect.orDie));
      const old = yield* world.rebuild();
      assert.isNull(old.modelId);
      assert.match(old.stop!.message, /changed while/);
      assert.isUndefined(world.saved.get(mine));
    }),
  ),
);

it.live("T6 a value that cannot be read stops only what uses it, and is named", () =>
  run(
    Effect.gen(function* () {
      const list = "[ 1 , 2 ]";
      const odd = [list, "+1", "1.2.3", ".", "1e999 meter", "NaN", "0.1 meter ^ 2"];
      const unused = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [
          studioTable(width, thk, ...odd.map((value, at) => [`odd${at}`, value, value] as const)),
          ownTable(),
        ],
      });
      const fine = yield* unused.rebuild();
      assert.isNull(fine.stop, JSON.stringify(fine.stop));

      const used = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, ["thk", list, list]), ownTable()],
      });
      const { stop } = yield* used.rebuild();
      assert.strictEqual(stop?.featureId, named("Base").featureId);
      assert.match(stop!.message, /cannot read the value of #thk/);

      // The last table counts, so its value must not be replaced by an older one.
      const hidden = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, thk), studioTable(["thk", list, list]), ownTable()],
      });
      const result = yield* hidden.rebuild();
      assert.match(result.stop!.message, /cannot read the value of #thk/);
      // Said for people already, and says more than the feature's name.
      assert.notProperty(result.stop, "unbuildable");
      assert.isNull(result.modelId);
    }),
  ),
);

// These name the lane's list for V2: the draft holds new values for a Variable Studio.
const setValues = Effect.fn("setValues")(function* (
  world: Effect.Success<ReturnType<typeof startWorld>>,
  values: Readonly<Record<string, string>>,
) {
  const { revision } = yield* world.mirror.readDraft({ threadId: mine });
  const variableChanges = Object.entries(values).map(([name, expression]) => ({
    elementId: SIZES,
    name,
    expression,
  }));
  yield* world.mirror.updateDraft(
    { threadId: mine, revision, operations: [], variableChanges },
    "user",
  );
});

// A later deletion or a rename must not change the first selection.
// A skipped cut makes the live positions too uncertain to pick again.
const deletionSequence = (color: boolean) =>
  run(
    Effect.gen(function* () {
      const tool = decodeFeature({
        btType: "BTMFeature-134",
        featureId: "tool",
        name: "Import",
        featureType: "importDerived",
        parameters: [],
      });
      const cut = decodeFeature({
        ...custom("cut"),
        featureType: "external",
        parameters: [
          bodyPick("entities", madeBy("tool")),
          { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "#thk" },
        ],
      });
      const panel = withoutSizes.slice(0, 2);
      const world = yield* startWorld(
        [
          [mine, [...panel, tool, cut]],
          [other, panel],
        ],
        {
          atEnd: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const part = from.header.parts[0]!;
      const extra = readShapeFile(exampleBodies());
      const synced = joinParts([
        { from, part },
        ...extra.header.parts.map((part) => ({ from: extra, part })),
      ])!;
      const bytes = withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
        solids: [part.partId, "one", "two"],
        createdBy: { [panel[1]!.featureId]: [part.partId], tool: ["one", "two"] },
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFile(
        yield* world.onshapeHasText(
          "",
          NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        ),
        bytes,
      );
      const x = pickedDeletion(5000);
      const y = decodeFeature({
        ...removeBodies(madeBy("tool")),
        featureId: "second",
        name: "Other",
      });
      if (color) {
        const { revision } = yield* world.mirror.readDraft({ threadId: mine });
        const [look] = looksIn(
          from.header,
          panel.map((f) => f.featureId),
        );
        yield* world.mirror.updateDraft(
          {
            threadId: mine,
            revision,
            operations: [],
            partLooks: [{ ...look!, color: [6, 7, 8] }],
          },
          "user",
        );
      }
      const check = Effect.fnUntraced(function* (both = false, unchecked = true) {
        const result = yield* world.rebuild();
        if (color) {
          const parts = readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header
            .parts;
          assert.lengthOf(
            parts.filter((p) => p.color.slice(0, 3).join() === "6,7,8"),
            1,
          );
          assert.isTrue(result.coverage?.looks?.[0]?.drawn);
        }
        const shown = readShapeFile(
          Buffer.from(world.saved.get(mine)!.bytes, "base64"),
        ).header.parts.map((p) => p.partId);
        const deletion = result.coverage?.features.find((f) => f.featureId === x.featureId);
        assert.isTrue(deletion?.drawn, JSON.stringify(result.coverage));
        assert.strictEqual(!!deletion?.unchecked, unchecked);
        assert.notInclude(shown, "two");
        assert.strictEqual(shown.includes("one"), !both);
        if (both)
          assert.isTrue(
            result.coverage?.features.find((f) => f.featureId === y.featureId)?.unchecked,
          );
      });
      yield* world.edit(mine, [addLast(x, cut.featureId)]);
      yield* check(false, false);
      const path = yield* Path.Path;
      const dir = path.join(world.stateDir, "userdata", "cad", "deletions");
      const record = Effect.gen(function* () {
        const files = yield* fs.readDirectory(dir);
        assert.lengthOf(files, 1);
        return yield* fs.readFileString(path.join(dir, files[0]!));
      });
      const original = yield* record;
      yield* setValues(world, { thk: "20 mm" });
      yield* check();
      yield* world.edit(mine, [addLast(y, x.featureId)]);
      yield* check(true);
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: y.featureId }]);
      yield* check();
      yield* world.edit(mine, [{ _tag: "update-feature", feature: { ...x, name: "Renamed" } }]);
      yield* check();
      yield* fs.remove(dir, { recursive: true });
      yield* setValues(world, { thk: "21 mm" });
      yield* check();
      // Recovery must keep the original selection version, even if that
      // first save already had a color and the live query still works.
      assert.strictEqual(yield* record, original);
      // Add another point in this same import, then take the first
      // deletion back. The remaining pick must not switch siblings.
      const nearest = decodeFeature({
        ...removeBodies(
          `qClosestTo(qBodyType(${madeBy("tool")},BodyType.SOLID),vector(-3,0,0)*meter)`,
        ),
        featureId: "nearest",
        name: "Near",
      });
      assert.deepEqual(previewBodies(bytes, [nearest])?.targets.nearest, ["one"]);
      yield* world.edit(mine, [addLast(nearest, x.featureId)]);
      const both = yield* world.rebuild();
      assert.deepEqual(
        both.coverage?.features.filter((f) => f.drawn && f.unchecked).map((f) => f.featureId),
        [x.featureId, nearest.featureId],
        JSON.stringify(both.coverage),
      );
      yield* setValues(world, { thk: "22 mm" });
      yield* world.rebuild();
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: x.featureId }]);
      const remaining = yield* world.rebuild();
      assert.isTrue(
        remaining.coverage?.features.find((f) => f.featureId === nearest.featureId)?.unchecked,
      );
      const shown = readShapeFile(
        Buffer.from(world.saved.get(mine)!.bytes, "base64"),
      ).header.parts.map((p) => p.partId);
      assert.include(shown, "two");
      assert.notInclude(shown, "one");
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  );
it.live.each([false, true])(
  "keeps each deletion across a resize, another deletion, Undo, rename and reopening (color %s)",
  deletionSequence,
);

// A raw feature saved with a size bypasses deletePart's pick guard. On
// first open its synced selection must not certify a rebuilt sibling.
it.live("rechecks a raw deletion saved with a size that rebuilds a sibling", () =>
  run(
    Effect.gen(function* () {
      const fixed = decodeFeature({
        ...custom("fixed"),
        featureType: "external",
        parameters: [
          { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "#thk" },
        ],
      });
      const panel = withoutSizes.slice(0, 2);
      const world = yield* startWorld(
        [
          [mine, [fixed, ...panel]],
          [other, panel],
        ],
        {
          atEnd: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const part = from.header.parts[0]!;
      const extra = readShapeFile(exampleBodies());
      const synced = joinParts([
        { from, part },
        { from: extra, part: extra.header.parts[1]! },
      ])!;
      const fs = yield* FileSystem.FileSystem;
      const bytes = withPartDetails(synced, (p) => ({ ...p, isSolid: true }), {
        solids: [part.partId, "two"],
        createdBy: { fixed: [part.partId, "two"] },
      });
      yield* fs.writeFile(
        yield* world.onshapeHasText(
          "",
          NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        ),
        bytes,
      );
      const raw = removeBodies(
        `qInFrontOfPlane(qBodyType(${madeBy("fixed")},BodyType.SOLID),plane(vector(1.5,0,0)*meter,vector(1,0,0)))`,
      );
      const original = previewBodies(bytes, [raw]);
      assert.deepEqual(original?.targets.remove, ["two"]);
      const { revision } = yield* world.mirror.readDraft({ threadId: mine });
      yield* world.mirror.updateDraft(
        {
          threadId: mine,
          revision,
          operations: [addLast(raw, panel.at(-1)!.featureId)],
          variableChanges: [{ elementId: SIZES, name: "thk", expression: "20 mm" }],
        },
        "user",
      );
      // No earlier drawing exists. Recover from the saved version after
      // another edit, as when opening a draft from an older installation.
      yield* setValues(world, { thk: "22 mm" });
      const result = yield* world.rebuild();
      const deletion = result.coverage?.features.find((f) => f.featureId === raw.featureId);
      assert.isDefined(deletion);
      // Recovery found the old pick. The rebuilt sibling prevents reuse,
      // but the live plane still has a valid answer on the current shapes.
      const path = yield* Path.Path;
      const dir = path.join(world.stateDir, "userdata", "cad", "deletions");
      const files = yield* fs.readDirectory(dir);
      assert.lengthOf(files, 1);
      const remembered: { readonly picks: unknown } = JSON.parse(
        yield* fs.readFileString(path.join(dir, files[0]!)),
      );
      assert.deepEqual(remembered.picks, original?.deletions);
      assert.isTrue(result.partly?.made.some((p) => p.syncedPartId === part.partId));
      assert.isTrue(deletion!.drawn);
      assert.isTrue(deletion!.unchecked);
      assert.isFalse(
        readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts.some(
          (p) => p.partId === "two",
        ),
      );
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

/** What the bracket with its own variables looks like at this thickness. */
const bracketAt = Effect.fn("bracketAt")(function* (size: string) {
  const own = yield* startWorld();
  yield* own.edit(mine, [thickness(size)]);
  yield* own.rebuild();
  return own.saved.get(mine)!.bytes;
});

it.live("R1 R4 a new value reaches every formula, also through a row the part does not have", () =>
  run(
    Effect.gen(function* () {
      const part = ["thk", "#half / 2 + #gap", "0.012 meter"] as const;
      const whole: ReadonlyArray<Row> = [
        ["gone", "32 mm", "0.032 meter"],
        ["half", "#gone / 2", "0.016 meter"],
        ["gap", "ceil(3.2) * 1 mm", "0.004 meter"],
        part,
        width,
        // Nothing uses it, and no change reaches it.
        ["sizes", "[1, 2]", "[ 1 , 2 ]"],
        // The part does not have it, so it does not matter that this cannot be worked out here.
        ["choices", "[#gone, #gone * 2]", "[ 0.03 meter , 0.06 meter ]"],
      ];
      const table = studioTable(width, part, whole.at(-2)!);
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [{ ...table, whole: studioTable(...whole).variables }, ownTable()],
      });
      const before = yield* world.rebuild();
      assert.isNull(before.stop, JSON.stringify(before.stop));

      // 64 mm / 2 / 2 and the gap of 4 mm, which no change reaches.
      yield* setValues(world, { gone: "64 mm" });
      const result = yield* world.rebuild();
      assert.isNull(result.stop, JSON.stringify(result.stop));
      assert.strictEqual(world.saved.get(mine)!.bytes, yield* bracketAt("20 mm"));

      yield* setValues(world, {});
      yield* world.rebuild();
      assert.strictEqual(world.saved.get(mine)!.bytes, yield* bracketAt("12 mm"));
    }),
  ),
);

it.live("R2 R3 a value that cannot be worked out is named, and no feature is blamed", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes]], {
        variableTables: [studioTable(width, thk), ownTable()],
      });
      yield* world.rebuild();
      for (const [name, values] of [
        ["thk", { thk: "#thk + 1 mm" }],
        ["width", { width: "#thk * 2" }],
        ["thk", { thk: "1 1/2 in" }],
        ["thk", { thk: "#nothing" }],
        ["thk", { thk: "20 deg" }],
        ["thk", { thk: "1 / 0 * mm" }],
        ["thk", { thk: "20" }],
      ] as const) {
        yield* setValues(world, values);
        const result = yield* world.rebuild();
        assert.deepInclude(result.stop, { featureId: null }, JSON.stringify(values));
        assert.include(result.stop!.message, `#${name}`);
        assert.isNull(result.modelId);
        assert.isTrue(result.features.every(({ status }) => status === "NOT_BUILT"));
      }
      // And it goes on from there.
      yield* setValues(world, { thk: "20 mm" });
      assert.isNull((yield* world.rebuild()).stop);
      assert.strictEqual(world.saved.get(mine)!.bytes, yield* bracketAt("20 mm"));
    }),
  ),
);

/** The draft as it is now, sent, with what this computer builds of `parts` as Onshape's answer. */
const sendNow = Effect.fn("sendNow")(function* (
  world: Effect.Success<ReturnType<typeof startWorld>>,
  supplied?: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const draft = yield* world.mirror.readDraft({ threadId: mine });
  const file = path.join(world.stateDir, "userdata", "cad-models", "onshape.cadm");
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  /** Onshape's shape is the one last built for `mine`. */
  const answer = Effect.suspend(() =>
    fs.writeFile(file, supplied ?? Buffer.from(world.saved.get(mine)!.bytes, "base64")),
  );
  const ids = readIds(
    supplied ? Buffer.from(supplied).toString("base64") : world.saved.get(mine)?.bytes,
  );
  const { revision, workingFeatures, operations, variableChanges } = draft;
  const sent = {
    threadId: mine,
    base: draft.manifest!.source,
    draft: { revision, workingFeatures, operations, variableChanges },
  };
  const compare = (partIds = ids, isOnNewerMain = false) =>
    world.rebuilds.compareSent({
      ...sent,
      isOnNewerMain,
      onshape: { modelId: "onshape", partIds },
    });
  /** What is known before there is a shape of Onshape. */
  const before = () =>
    world.rebuilds.whyNotCompared({ threadId: mine, base: draft.manifest!.source });
  return { answer, compare, before, file };
});
const readIds = (model: string | undefined) => {
  if (model === undefined) return ["none"];
  const bytes = Buffer.from(model, "base64");
  const header: { readonly parts: ReadonlyArray<{ readonly partId: string }> } = JSON.parse(
    bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString(),
  );
  return header.parts.map(({ partId }) => partId);
};

// A committed size must start from the saved snapshot, even if the panel's
// next disk read stalls. Only a checked picture may precede the strict verdict.
it.live.each(["agent", "user", "agent after a rename"] as const)(
  "starts a saved size from the %s before rereading, then checks the feature list",
  (mode) =>
    run(
      Effect.gen(function* () {
        const unknown = decodeFeature({
          ...custom("opaque"),
          featureType: "external",
          parameters: [],
        });
        const world = yield* startWorld(
          [
            [mine, [unknown, ...withoutSizes.slice(0, 2)]],
            [other, withoutSizes.slice(0, 2)],
          ],
          {
            robot: true,
            variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          },
        );
        yield* world.rebuild(other);
        yield* world.onshapeHas(other);
        const input = { threadId: mine };
        const author = mode === "agent after a rename" ? "agent" : mode;
        if (mode === "agent after a rename") {
          const header = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64")).header;
          const draft = yield* world.mirror.readDraft(input);
          const [look] = looksIn(
            header,
            draft.workingFeatures.map((f) => f.featureId),
          );
          yield* world.mirror.updateDraft(
            {
              ...input,
              revision: draft.revision,
              operations: [],
              partLooks: [{ ...look!, name: "Panel" }],
            },
            "user",
          );
        }
        const initial = yield* world.mirror.readDraft(input);
        if (author === "agent") world.showStudio(initial.manifest!.source);
        else world.showRobot(initial.manifest!.source, readIds(world.saved.get(other)?.bytes)[0]!);
        let builds = 0;
        const events: string[] = [];
        const tracer = Tracer.make({
          span(options) {
            if (options.name === "LocalBuilder.build") builds++;
            if (options.name === "CadLocalRebuilds.buildInParts") events.push("partial");
            if (options.name === "CadLocalRebuilds.build") events.push("strict");
            return new Tracer.NativeSpan(options);
          },
        });
        // Only one subscription should start reads. A second status timer can otherwise
        // take the start lock behind the read gate that the first picture must release.
        yield* world.rebuilds
          .watch(input)
          .pipe(Stream.runDrain, Effect.withTracer(tracer), Effect.forkScoped);
        const watch = world.rebuilds.watch(input, "observe");
        yield* watch.pipe(
          Stream.filter(
            (state) =>
              state.rebuilding === null && state.result?.draftRevision === initial.revision,
          ),
          Stream.runHead,
          Effect.timeout("30 seconds"),
        );
        events.length = 0;
        const release = yield* Deferred.make<void>();
        world.beforeReads(Deferred.await(release));
        const { revision } = yield* world.mirror.updateDraft(
          {
            ...input,
            revision: initial.revision,
            operations: [],
            variableChanges: [{ elementId: SIZES, name: "thk", expression: "20 mm" }],
          },
          author,
        );
        const first = yield* watch.pipe(
          Stream.filter(
            (state) =>
              state.partPicture?.draftRevision === revision ||
              state.result?.draftRevision === revision,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("12 seconds"),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        );
        assert.strictEqual(events[0], "partial", events.join(", "));
        assert.strictEqual((yield* world.rebuilds.current(input)).immediateSize, revision);
        assert.strictEqual(first.rebuilding, revision);
        assert.notStrictEqual(first.result?.draftRevision, revision);
        assert.isDefined(first.partPicture?.partly?.level);
        assert.isTrue(isResult(first.partPicture!.result));
        if (mode === "agent after a rename") {
          assert.isTrue(first.partPicture?.result.coverage?.looks?.[0]?.drawn);
          assert.strictEqual(
            readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header.parts[0]
              ?.name,
            "Panel",
          );
        }
        const verdict = yield* world.rebuild();
        assert.strictEqual(verdict.draftRevision, revision);
        assert.strictEqual(verdict.partly?.modelId, first.partPicture?.modelId);
        assert.isNotNull(verdict.stop);
        assert.deepEqual(events, ["partial", "strict"]);
        const changed = Effect.fnUntraced(function* (thk: string) {
          events.length = 0;
          builds = 0;
          yield* setValues(world, { thk });
          const { revision } = yield* world.mirror.readDraft(input);
          const state = yield* world.until(mine, (s) => s.result?.draftRevision === revision);
          return state.result!.partly!.modelId;
        });
        const second = yield* changed("22 mm");
        assert.notStrictEqual(second, verdict.partly!.modelId);
        assert.strictEqual(builds, 2);
        assert.strictEqual(yield* changed("20 mm"), verdict.partly!.modelId);
        assert.strictEqual(builds, 1);
        assert.include(events, "strict");
        assert.strictEqual(yield* changed("22 mm"), second);
        assert.strictEqual(builds, 1);
      }),
    ),
);

// The editor sends a bare number with its previous unit. Arithmetic is a
// valid draft, but the estimate must leave it to the normal rebuild.
it.live("literal sizes go to the estimator while expressions still rebuild", () =>
  run(
    Effect.gen(function* () {
      const targets: number[] = [];
      const world = yield* startWorld(
        [
          [mine, withoutSizes.slice(0, 2)],
          [other, withoutSizes.slice(0, 2)],
        ],
        {
          robot: true,
          variableTables: [studioTable(width, ["thk", "36 in", "0.9144 meter"]), ownTable()],
          estimate: ({ target }) =>
            Effect.sync(() => {
              targets.push(target);
              return null;
            }),
        },
      );
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      const input = { threadId: mine };
      const initial = yield* world.mirror.readDraft(input);
      world.showStudio(initial.manifest!.source);
      const done = yield* Deferred.make<void>();
      let expected = -1;
      const panel = world.rebuilds.withEstimates(input, world.rebuilds.watch(input), () =>
        Effect.die("no estimate"),
      );
      yield* panel.pipe(
        Stream.runForEach((state) =>
          state.result?.draftRevision === initial.revision + 3
            ? Deferred.succeed(done, undefined)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* world.until(mine, (s) => s.result?.draftRevision === initial.revision);
      for (const expression of ["60 in", "36 in + 2 in", "5 ft"]) {
        expected = (yield* world.mirror.readDraft(input)).revision + 1;
        yield* setValues(world, { thk: expression });
        const result = yield* world.rebuild();
        assert.strictEqual(result.draftRevision, expected);
        assert.isNull(result.stop);
      }
      yield* Deferred.await(done).pipe(Effect.timeout("5 seconds"));
      assert.deepEqual(
        targets.map((n) => Math.round(n * 1000)),
        [1524, 1524],
      );
    }),
  ),
);

// The real rebuild can arrive after the estimate has already been replaced
// by an exact preview. Even then a missed body must disable further estimates.
it.live.each(["local", "exact", "handoff", "late"] as const)(
  "only the panel sees an estimate, and only comparable drawings can disable the next one (%s)",
  (order) =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const allowComparison = yield* Deferred.make<void>();
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const comparing = yield* Deferred.make<void>();
        const file = new Uint8Array([1, 2, 3]);
        const sizes: number[][] = [];
        const started = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();
        const unknown = decodeFeature({
          ...custom("opaque"),
          featureType: "external",
          parameters: [],
        });
        const world = yield* startWorld(
          [
            [mine, [unknown, ...withoutSizes.slice(0, 2)]],
            [other, withoutSizes.slice(0, 2)],
          ],
          {
            robot: true,
            variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
            estimate: (input) => {
              sizes.push([input.value, input.target]);
              if (order === "late")
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                );
              return Effect.succeed({ file, boxes: new Map() });
            },
          },
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            // The Undo cache can read the same file independently.
            // Only delay the comparison until after publication.
            readFile: (path) =>
              fs.readFile(path).pipe(
                Effect.tap(
                  Effect.gen(function* () {
                    if (order !== "handoff") return;
                    const span = yield* Effect.currentSpan.pipe(Effect.orElseSucceed(() => null));
                    if (span?.name !== "CadLocalRebuilds.compareEstimate") return;
                    yield* Deferred.succeed(comparing, undefined);
                    yield* Deferred.await(allowComparison);
                  }),
                ),
              ),
          }),
        );
        yield* world.rebuild(other);
        yield* world.onshapeHas(other);
        const input = { threadId: mine };
        const initial = yield* world.mirror.readDraft(input);
        world.showStudio(initial.manifest!.source);
        const seen = yield* Deferred.make<CadLocalRebuild>();
        const released = yield* Deferred.make<void>();
        const records: CadLocalRebuild[] = [];
        const exact = yield* SubscriptionRef.make<CadLocalRebuild["preview"]>(undefined);
        const saved = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        const interim = yield* Deferred.make<void>();
        const received = yield* Deferred.make<void>();
        // The viewer can receive a building update after save, before
        // the public stream delivers the replacement picture.
        const states = Stream.zipLatestAll(
          world.rebuilds
            .watch(input)
            .pipe(
              Stream.tap((state) =>
                order === "handoff" &&
                (state.partPicture || (state.result?.draftRevision ?? -1) > initial.revision)
                  ? Effect.andThen(Deferred.succeed(saved, undefined), Deferred.await(deliver))
                  : Effect.void,
              ),
            ),
          SubscriptionRef.changes(exact),
        ).pipe(
          Stream.map(([state, preview]) =>
            preview && state.rebuilding === preview.draftRevision ? { ...state, preview } : state,
          ),
        );
        const panel = world.rebuilds.withEstimates(input, states, (bytes) =>
          Effect.sync(() => {
            assert.strictEqual(bytes, file);
            return {
              modelId: "estimate-1",
              relativeUrl: "/assets/temp/estimate.cadm",
              release: () => Deferred.doneUnsafe(released, Exit.void),
            };
          }),
        );
        yield* panel.pipe(
          Stream.runForEach((state) => {
            records.push(state);
            if (state.preview?._tag === "building") Deferred.doneUnsafe(interim, Exit.void);
            if (state.partPicture || (state.result?.draftRevision ?? -1) > initial.revision)
              Deferred.doneUnsafe(received, Exit.void);
            return state.estimate ? Deferred.succeed(seen, state) : Effect.void;
          }),
          Effect.withTracer(tracer),
          Effect.forkScoped,
        );
        yield* world.until(mine, (state) => state.result?.draftRevision === initial.revision);
        const previous = world.saved.get(mine);
        const resume = yield* Deferred.make<void>();
        world.beforeSave(Deferred.await(resume));
        const path = yield* Path.Path;
        const folder = path.join(world.stateDir, "userdata", "cad-models");
        yield* fs.makeDirectory(folder, { recursive: true });
        world.afterSave(
          Effect.suspend(() => {
            const { modelId, bytes } = world.saved.get(mine)!;
            const target = path.join(folder, modelId + ".cadm");
            return fs.writeFile(target, Buffer.from(bytes, "base64")).pipe(Effect.orDie);
          }),
        );
        yield* setValues(world, { thk: "22 mm" });
        const { revision } = yield* world.mirror.readDraft(input);
        if (order === "late") {
          yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
          yield* Deferred.succeed(resume, undefined);
          yield* Deferred.await(cancelled).pipe(Effect.timeout("5 seconds"));
          assert.isTrue(records.every((s) => !s.estimate));
          return;
        }
        const preview = yield* Deferred.await(seen).pipe(Effect.timeout("5 seconds"));
        assert.strictEqual(preview.rebuilding, revision);
        assert.strictEqual(preview.estimate?.baseModelId, world.saved.get(other)!.modelId);
        assert.strictEqual(preview.estimate?.draftRevision, revision);
        assert.isDefined(preview.estimate?.modelId);
        assert.deepEqual(sizes, [[0.012, 0.022]]);
        assert.strictEqual(preview.result?.draftRevision, initial.revision);
        assert.isUndefined((yield* world.rebuilds.current(input)).estimate);
        assert.isUndefined((yield* world.until(mine, (s) => s.rebuilding === revision)).estimate);
        assert.strictEqual(world.saved.get(mine), previous);
        if (order === "exact") {
          yield* SubscriptionRef.set(exact, {
            _tag: "ready",
            batchId: CadBatchId.make("checked"),
            featureIds: {},
            draftRevision: revision,
            modelId: "exact",
          });
          yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
        }
        yield* Deferred.succeed(resume, undefined);
        if (order === "handoff") {
          yield* Deferred.await(saved).pipe(Effect.timeout("5 seconds"));
          yield* SubscriptionRef.set(exact, { _tag: "building", draftRevision: revision });
          yield* Deferred.await(interim).pipe(Effect.timeout("5 seconds"));
          assert.isFalse(yield* Deferred.isDone(released));
          yield* Deferred.succeed(deliver, undefined);
          yield* Deferred.await(received).pipe(Effect.timeout("5 seconds"));
          for (const state of records.slice(records.indexOf(preview))) {
            assert.isTrue(
              state.estimate?.draftRevision === revision ||
                state.partPicture?.result.draftRevision === revision ||
                state.result?.draftRevision === revision,
            );
          }
        }
        yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
        const verdict = yield* world.rebuild();
        assert.strictEqual(verdict.draftRevision, revision);
        assert.isDefined(verdict.partly?.modelId);
        assert.isTrue(records.every((s) => !s.partPicture || !s.estimate));
        assert.isUndefined(records.at(-1)?.estimate);
        assert.isAbove(verdict.partly!.made.length, 0);
        if (order === "handoff") yield* Deferred.await(comparing).pipe(Effect.timeout("5 seconds"));
        yield* Deferred.succeed(allowComparison, undefined);
        yield* setValues(world, { thk: "23 mm" });
        const next = yield* world.rebuild();
        assert.isAbove(next.draftRevision, revision);
        if (order === "handoff") {
          const events = spans.flatMap((span) => span.events);
          assert.lengthOf(
            events.filter(([name]) => name.includes("CAD size estimate compared")),
            1,
          );
        }
        assert.deepEqual(sizes, [[0.012, 0.022]]);
      }),
    ),
);

it.live("a late estimate cannot displace an exact picture or a newer revision", () =>
  run(
    Effect.gen(function* () {
      const started = yield* Deferred.make<number>();
      const cancelled = yield* Deferred.make<void>();
      const world = yield* startWorld(
        [
          [mine, withoutSizes.slice(0, 2)],
          [other, withoutSizes.slice(0, 2)],
        ],
        {
          robot: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          estimate: ({ target }) =>
            Deferred.succeed(started, target).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            ),
        },
      );
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      const input = { threadId: mine };
      const initial = yield* world.mirror.readDraft(input);
      world.showStudio(initial.manifest!.source);
      const status = yield* SubscriptionRef.make<CadLocalRebuild>({
        rebuilding: null,
        result: null,
      });
      const seen = yield* Deferred.make<void>();
      const newer = yield* Deferred.make<void>();
      let expected = -1;
      const states: CadLocalRebuild[] = [];
      const panel = world.rebuilds.withEstimates(input, SubscriptionRef.changes(status), () =>
        Effect.die("must not issue an estimate after replacement"),
      );
      yield* panel.pipe(
        Stream.runForEach((state) => {
          states.push(state);
          if (state.rebuilding === expected) return Deferred.succeed(newer, undefined);
          return Deferred.succeed(seen, undefined);
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(seen).pipe(Effect.timeout("3 seconds"));
      yield* setValues(world, { thk: "5 ft" });
      const { revision } = yield* world.mirror.readDraft(input);
      const pending = { rebuilding: revision, result: null };
      yield* SubscriptionRef.set(status, pending);
      assert.closeTo(
        yield* Deferred.await(started).pipe(Effect.timeout("3 seconds")),
        1.524,
        1e-10,
      );
      yield* SubscriptionRef.set(status, {
        ...pending,
        preview: {
          _tag: "ready",
          batchId: CadBatchId.make("checked"),
          featureIds: {},
          draftRevision: revision,
          modelId: "exact",
        },
      });
      yield* Deferred.await(cancelled).pipe(Effect.timeout("3 seconds"));
      yield* SubscriptionRef.set(status, pending);
      expected = revision + 1;
      yield* SubscriptionRef.set(status, { rebuilding: expected, result: null });
      yield* Deferred.await(newer).pipe(Effect.timeout("3 seconds"));
      assert.isTrue(states.every((state) => !state.estimate));
    }),
  ),
);

// A failed rebuild can lose the whole picture when earlier edits disappear,
// change value or are recreated. Only unchanged edits still count as drawn.
// Reverted edits must not block a replacement, and an empty draft clears it.
const endings = [
  "undo",
  "undo last edit",
  "busy",
  "busy undo",
  "busy restored",
  "busy restart",
  "busy second viewer",
  "busy refusal",
  "busy clear",
  "new base",
  "insertion",
  "undo omission",
  "undo uncertain size",
  "restore solid",
  "recreated edits",
  "renamed pair",
  "identical survivor",
  "updated pick",
  "ambiguous pick",
  "same edge",
  "changed edge",
];
it.live.each(endings)("selects and labels the previous drawing after %s", (end) =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
        robot: true,
        variableTables: [
          studioTable(width, ["thk", "12 mm", "0.012 meter"], ["gap", "4 mm", "0.004 meter"]),
          ownTable(),
        ],
      });
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHas(other);
      const input = { threadId: mine };
      const draft = world.mirror.readDraft(input);
      const source = (yield* draft).manifest!.source;
      world.showStudio(source);
      const status = yield* SubscriptionRef.make<CadLocalRebuild>({
        rebuilding: null,
        result: null,
      });
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      yield* world.rebuilds
        .withEstimates(input, SubscriptionRef.changes(status), () => Effect.die("no estimate"))
        .pipe(
          Stream.runForEach((s) => SubscriptionRef.set(seen, s)),
          Effect.forkScoped,
        );
      const until = (revision?: number) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => !!s && s.result?.draftRevision === revision),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("3 seconds"),
        );
      yield* until();
      const publish = Effect.fnUntraced(function* (
        drawn: boolean,
        building = false,
        partial = false,
      ) {
        const current = yield* draft;
        const { revision, variableChanges } = current;
        yield* SubscriptionRef.set(status, {
          rebuilding: building ? revision : null,
          result: {
            draftRevision: revision,
            features: [],
            leftOut: [],
            stop: null,
            modelId: drawn ? "plate" : partial ? "partial" : null,
            coverage: {
              source,
              features:
                drawingCoverage(current).coverage?.features.map((f) => ({
                  ...f,
                  drawn:
                    (drawn && end !== "restore solid") ||
                    (partial && f.featureId === "replacement"),
                })) ?? [],
              sizes: variableChanges.map(({ elementId, name }) => ({
                elementId,
                name,
                drawn: drawn && name !== "gap",
                ...(end === "undo uncertain size" &&
                  name === "gap" && { uncertainParts: ["Motor"] }),
              })),
            },
          },
        });
        return (yield* until(revision))!;
      });
      const twin = { ...reflect, featureId: OnshapeFeatureId.make("twin") };
      const edge = end === "same edge" || end === "changed edge";
      const update = (id: string): CadOperation => ({
        _tag: "update-feature",
        feature: {
          ...withoutSizes[1]!,
          parameters: [
            bodyPick(
              "entities",
              edge
                ? `sketchEntityQuery(makeId("${id}"), EntityType.EDGE, "${end === "same edge" ? "copy" : id}")`
                : madeBy(id),
            ),
          ],
        },
      });
      if (
        edge ||
        end === "identical survivor" ||
        end === "updated pick" ||
        end === "ambiguous pick"
      )
        yield* world.edit(mine, [
          addLast(reflect, withoutSizes[0]!.featureId),
          ...(edge || end === "updated pick" ? [] : [addLast(twin, reflect.featureId)]),
          ...(end === "identical survivor" ? [] : [update("copy")]),
        ]);
      if (end === "insertion" || end === "recreated edits")
        yield* world.edit(mine, [addLast(reflect, (yield* draft).baseFeatures.at(-1)!.featureId)]);
      if (end === "renamed pair" || end.startsWith("busy"))
        yield* world.edit(mine, [
          addLast(reverseSolids[0]!, (yield* draft).baseFeatures.at(-1)!.featureId),
          addLast(reverseSolids[1]!, reflect.featureId),
        ]);
      if (end === "restore solid")
        yield* world.edit(mine, [
          { _tag: "delete-feature", featureId: (yield* draft).baseFeatures.at(-1)!.featureId },
        ]);
      yield* setValues(
        world,
        end === "undo omission" || end === "undo uncertain size"
          ? { thk: "22 mm", gap: "8 mm" }
          : { thk: "22 mm" },
      );
      const initial = yield* draft;
      const before = yield* publish(true, end === "undo");
      if (end.startsWith("busy")) {
        // The worker finished with a file but lost both body edits. A save,
        // then a busy notification, repeat that file before the next result.
        yield* setValues(world, { thk: "30 mm" });
        const rejected = yield* publish(false, false, true);
        if (end === "busy") {
          // Without an open panel, the worker history must make the same choice.
          const prior = workerPicture(undefined, initial, "synced", before.result!, () => false);
          const now = yield* draft;
          const headless = workerPicture(prior, now, "synced", rejected.result!, () => false);
          assert.deepEqual(headless?.picture.modelId, rejected.retained?.modelId);
          assert.deepEqual(headless?.kept?.coverage, rejected.retained?.coverage);
          assert.isUndefined(
            workerPicture(prior, now, "other", rejected.result!, () => false)?.kept,
          );
          assert.isUndefined(
            workerPicture(undefined, now, "synced", rejected.result!, () => false)?.kept,
          );
          assert.isUndefined(
            workerPicture(
              headless,
              now,
              "synced",
              {
                ...rejected.result!,
                modelId: "full",
                coverage: before.result!.coverage!,
              },
              () => false,
            )?.kept,
          );
        }
        assert.strictEqual(rejected.retained?.draftRevision, before.result!.draftRevision);
        assert.deepEqual(
          rejected.retained?.coverage.features.map((f) => [f.featureId, f.drawn]),
          [
            ["copy", true],
            ["remove", true],
          ],
        );
        const repeat = Effect.fnUntraced(function* (rebuilding: number | null) {
          yield* SubscriptionRef.set(status, {
            rebuilding,
            result: rejected.result,
            ...(rebuilding === null && { placingDraft: true as const }),
          });
          return yield* SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => s !== rejected && s?.rebuilding === rebuilding),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.timeout("3 seconds"),
          );
        });
        if (end === "busy refusal") {
          // A failed check can return the local result to the panel.
          const draftRevision = rejected.result!.draftRevision;
          const problem = {
            featureId: reflect.featureId,
            name: "Mirror",
            featureType: "mirror",
            status: "ERROR" as const,
            reason: null,
            parameterId: null,
            operationIndex: 0,
            brokenBefore: false,
          };
          yield* SubscriptionRef.set(status, {
            rebuilding: null,
            result: rejected.result,
            preview: {
              _tag: "failed",
              draftRevision,
              problems: [problem],
              partial: {
                _tag: "partial",
                draftRevision,
                batchId: CadBatchId.make("checked"),
                modelId: "checked",
                omitted: 1,
                featureIds: {},
              },
            },
            verdict: { _tag: "disagrees", draftRevision, causes: [{ _tag: "failed", problem }] },
          });
          const shown = yield* SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => s?.preview?._tag === "failed"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.timeout("3 seconds"),
          );
          assert.isUndefined(shown?.retained);
          assert.strictEqual(shown?.result, rejected.result);
          yield* setValues(world, { thk: "32 mm" });
          const busy = yield* repeat((yield* draft).revision);
          assert.strictEqual(busy?.result, rejected.result);
          assert.isUndefined(busy?.retained);
          return;
        }
        // A second panel opened before the save has already displayed
        // the partial result. Only the first panel has the older drawing.
        const second = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
        const secondAt = (matches: (s: CadLocalRebuild) => boolean) =>
          SubscriptionRef.changes(second).pipe(
            Stream.filter((s) => !!s && matches(s)),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.timeout("3 seconds"),
          );
        if (end === "busy second viewer") {
          yield* world.rebuilds
            .withEstimates(input, SubscriptionRef.changes(status), () => Effect.die("no estimate"))
            .pipe(
              Stream.runForEach((s) => SubscriptionRef.set(second, s)),
              Effect.forkScoped,
            );
          assert.strictEqual((yield* secondAt(() => true))?.result, rejected.result);
        }
        yield* setValues(world, { thk: "32 mm" });
        const saved = yield* repeat(null);
        if (end === "busy second viewer")
          assert.strictEqual((yield* secondAt((s) => !!s.placingDraft))?.result, rejected.result);
        const busy = yield* repeat((yield* draft).revision);
        if (end === "busy second viewer") {
          const otherPanel = yield* secondAt((s) => s.rebuilding === busy?.rebuilding);
          assert.strictEqual(otherPanel?.result, rejected.result);
          assert.isUndefined(otherPanel?.retained);
        }
        if (end === "busy restart") {
          const fresh = yield* world.rebuilds
            .withEstimates(input, SubscriptionRef.changes(status), () => Effect.die("no estimate"))
            .pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout("3 seconds"));
          assert.isNull(fresh.result);
          assert.isUndefined(fresh.retained);
          return;
        }
        assert.deepEqual(busy?.retained, rejected.retained);
        assert.deepEqual(saved?.retained, rejected.retained);
        if (end === "busy undo") {
          yield* setValues(world, { thk: "30 mm" });
          assert.deepEqual((yield* repeat((yield* draft).revision))?.retained, rejected.retained);
        }
        if (end === "busy clear") {
          yield* world.edit(mine, [
            { _tag: "delete-feature", featureId: reverseSolids[1]!.featureId },
            { _tag: "delete-feature", featureId: reflect.featureId },
          ]);
          yield* setValues(world, {});
          assert.isUndefined((yield* repeat((yield* draft).revision))?.retained);
          assert.isUndefined((yield* publish(false)).retained);
        } else if (end === "busy restored") {
          const restored = yield* publish(true);
          assert.isUndefined(restored.retained);
          assert.strictEqual(restored.result?.draftRevision, (yield* draft).revision);
        } else {
          assert.deepEqual((yield* publish(false, false, true)).retained, rejected.retained);
        }
        return;
      }
      if (end === "restore solid") {
        const { baseFeatures } = yield* draft;
        yield* world.edit(mine, [addLast(baseFeatures[1]!, baseFeatures[0]!.featureId)]);
        const held = (yield* publish(false)).retained;
        assert.strictEqual(held?.modelId, "plate");
        assert.isTrue(held?.coverage.features[0]?.removed);
        assert.isFalse(held?.coverage.features[0]?.drawn);
        return;
      }
      if (end === "identical survivor") {
        yield* world.edit(mine, [{ _tag: "delete-feature", featureId: twin.featureId }]);
        const held = (yield* publish(false)).retained;
        assert.deepEqual(
          held?.coverage.features.map((f) => [f.featureId, f.drawn]),
          [
            ["copy", true],
            ["twin", false],
          ],
        );
        return;
      }
      if (edge || end === "updated pick" || end === "ambiguous pick") {
        yield* world.edit(mine, [
          { _tag: "delete-feature", featureId: reflect.featureId },
          ...(end === "ambiguous pick"
            ? [{ _tag: "delete-feature" as const, featureId: twin.featureId }]
            : []),
          addLast(
            { ...reflect, featureId: OnshapeFeatureId.make("replacement") },
            withoutSizes[0]!.featureId,
          ),
          update("replacement"),
        ]);
        yield* setValues(world, { thk: "30 mm" });
        const held = (yield* publish(false, false, !edge)).retained;
        assert.strictEqual(held?.modelId, "plate");
        assert.strictEqual(
          held?.coverage.features[1]?.drawn,
          end === "updated pick" || end === "same edge",
        );
        return;
      }
      if (end === "renamed pair") {
        const next = OnshapeFeatureId.make("next");
        yield* world.edit(mine, [
          { _tag: "delete-feature", featureId: reverseSolids[1]!.featureId },
          { _tag: "delete-feature", featureId: reflect.featureId },
          addLast(
            { ...reverseSolids[0]!, featureId: next, name: "New" },
            (yield* draft).baseFeatures.at(-1)!.featureId,
          ),
          addLast(
            {
              ...removeBodies(`qSubtraction(${otherSolids}, ${madeBy("next")})`),
              featureId: OnshapeFeatureId.make("again"),
            },
            next,
          ),
        ]);
        yield* setValues(world, { thk: "30 mm" });
        const held = (yield* publish(false, false, true)).retained;
        assert.strictEqual(held?.modelId, "plate");
        assert.deepEqual(
          held?.coverage.features.map((f) => [f.featureId, f.drawn]),
          [
            ["next", true],
            ["again", true],
          ],
        );
        yield* setValues(world, { thk: "32 mm" });
        assert.isUndefined((yield* publish(true)).retained);
        return;
      }
      if (end === "recreated edits") {
        const anchor = (yield* draft).baseFeatures.at(-1)!.featureId;
        let last = reflect.featureId;
        // Every step replaces the feature identity. Exercise each combination
        // of an unchanged, changed or removed size with and without a picture.
        for (const thk of ["22 mm", "30 mm", undefined]) {
          const next = OnshapeFeatureId.make(last + "-new");
          yield* world.edit(mine, [
            { _tag: "delete-feature", featureId: last },
            addLast({ ...reflect, featureId: next, name: "New" }, anchor),
          ]);
          last = next;
          yield* setValues(world, thk ? { thk, gap: "9 mm" } : { gap: "9 mm" });
          const held = (yield* publish(false)).retained;
          assert.strictEqual(held?.modelId, "plate");
          assert.deepEqual(
            held?.coverage.features.map((f) => [f.featureId, f.drawn, f.removed]),
            [[next, true, undefined]],
          );
          const size = held?.coverage.sizes.find((s) => s.name === "thk");
          assert.strictEqual(size?.drawn, thk === "22 mm");
          assert.strictEqual(!!size?.removed, !thk);
          yield* setValues(world, thk ? { thk, gap: "10 mm" } : { gap: "10 mm" });
          const replacement = yield* publish(false, false, true);
          assert.strictEqual(replacement.retained?.modelId, "plate");
          // Restore the original picture for the next combination.
          yield* world.edit(mine, [
            { _tag: "delete-feature", featureId: last },
            addLast(reflect, anchor),
          ]);
          last = reflect.featureId;
          yield* setValues(world, { thk: "22 mm" });
          assert.isUndefined((yield* publish(true)).retained);
        }
        return;
      }
      if (end === "undo omission" || end === "undo uncertain size") {
        yield* setValues(world, { thk: "22 mm" });
        const held = (yield* publish(false)).retained;
        assert.strictEqual(held?.modelId, "plate");
        // Only a partial drawing can still show the size after Undo.
        assert.strictEqual(
          held?.coverage.sizes.some((s) => s.name === "gap" && s.removed),
          end === "undo uncertain size",
        );
        return;
      }
      if (end === "insertion")
        yield* world.edit(mine, [
          addLast(custom("insert"), (yield* draft).baseFeatures.at(-1)!.featureId),
        ]);
      yield* setValues(world, { thk: "22 mm", gap: "8 mm" });
      const after = yield* publish(false);
      assert.strictEqual(after.retained?.draftRevision, before.result!.draftRevision);
      assert.strictEqual(after.retained?.modelId, "plate");
      if (end === "insertion") {
        assert.deepEqual(
          after.retained?.coverage.features.map((f) => f.drawn),
          [false, true],
        );
        const inserted = (yield* draft).workingFeatures.at(-2)!;
        yield* world.edit(mine, [addLast(custom("next"), inserted.featureId)]);
        assert.strictEqual((yield* publish(false)).retained?.modelId, "plate");
        yield* world.edit(mine, [addLast(custom("last"), inserted.featureId)]);
        assert.strictEqual((yield* publish(false, false, true)).retained?.modelId, "plate");
        for (const id of ["last", "next"]) {
          yield* world.edit(mine, [
            { _tag: "delete-feature", featureId: OnshapeFeatureId.make(id) },
          ]);
          assert.strictEqual(
            (yield* publish(false)).retained?.draftRevision,
            before.result!.draftRevision,
          );
        }
        return;
      }
      assert.deepEqual(
        after.retained?.coverage.sizes.map((s) => s.drawn),
        [true, false],
      );
      assert.deepEqual(
        after.result!.coverage?.sizes.map((s) => s.drawn),
        [false, false],
      );
      if (end === "new base") world.saved.set(other, { modelId: "other", revision: 2, bytes: "" });
      yield* setValues(
        world,
        end === "undo"
          ? { gap: "10 mm" }
          : end === "undo last edit"
            ? { thk: "22 mm" }
            : { thk: "22 mm", gap: "10 mm" },
      );
      const undone = yield* publish(false);
      if (end === "new base") assert.isUndefined(undone.retained);
      else {
        assert.strictEqual(undone.retained?.modelId, "plate");
        if (end === "undo") {
          assert.isTrue(undone.retained?.coverage.sizes.find((s) => s.name === "thk")?.removed);
          yield* setValues(world, {});
          assert.isUndefined((yield* publish(false)).retained);
        }
      }
    }),
  ),
);

// A synced deletion does not explain a newly lost body. A drawing
// that made the parts but cannot attribute the size must still win.
it.live.each([
  "quick",
  "no estimate",
  "lost body",
  "unrelated deletion",
  "deletion without a plan",
  "drawn",
  "one of two",
  "uncertain motor",
])("chooses a size picture on a mirrored base (%s)", (mode) =>
  run(
    Effect.gen(function* () {
      const motor = mode === "uncertain motor";
      const deletion = mode === "unrelated deletion" || mode === "deletion without a plan";
      const quick = mode !== "no estimate" && !deletion && mode !== "one of two";
      const world = yield* startWorld([[mine, [...withoutSizes.slice(0, 2), ...reverseSolids]]], {
        puppet: true,
        robot: true,
        variableTables: [
          studioTable(width, ["thk", "12 mm", "0.012 meter"], ["pinGap", "5.5 in", "0.1397 meter"]),
          ownTable(),
        ],
        estimate: () => Effect.succeed(quick ? { file: exampleBodies(), boxes: new Map() } : null),
      });
      const fs = yield* FileSystem.FileSystem;
      const drawn = mode === "drawn" || mode === "one of two";
      yield* fs.writeFileString(
        world.worker + ".partial",
        JSON.stringify({
          modelId: "partial",
          made: motor
            ? Array.from({ length: 88 }, (_, i) => ({ partId: "p" + i }))
            : drawn || mode === "lost body"
              ? [{ partId: "plate" }]
              : [],
          drawnVariables: drawn ? ["thk_" + SIZES] : [],
          omittedPartIds:
            mode === "deletion without a plan" || motor || mode === "drawn" || mode === "quick"
              ? []
              : ["two"],
        }),
      );
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHasText("");
      const input = { threadId: mine };
      const initial = yield* world.mirror.readDraft(input);
      world.showStudio(initial.manifest!.source);
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      const issued = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      yield* world.rebuilds
        .withEstimates(input, world.rebuilds.watch(input), () =>
          Effect.succeed({
            modelId: "quick",
            relativeUrl: "/temp",
            release: () => Deferred.doneUnsafe(released, Exit.void),
          }),
        )
        .pipe(
          Stream.runForEach((state) => {
            if (state.estimate) Deferred.doneUnsafe(issued, Exit.void);
            return SubscriptionRef.set(seen, state);
          }),
          Effect.forkScoped({ startImmediately: true }),
        );
      const settled = (revision: number) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => s?.rebuilding === null && s.result?.draftRevision === revision),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("5 seconds"),
        );
      yield* settled(initial.revision);
      if (quick) {
        world.beforeSave(Deferred.await(issued));
        world.beforeDrop(Deferred.await(issued));
      }
      if (deletion)
        yield* world.edit(mine, [
          { _tag: "delete-feature", featureId: reverseSolids[1]!.featureId },
        ]);
      yield* setValues(
        world,
        motor
          ? { pinGap: "6.5 in" }
          : mode === "one of two"
            ? { thk: "22 mm", width: "90 mm" }
            : { thk: "22 mm" },
      );
      const state = yield* settled((yield* world.mirror.readDraft(input)).revision);
      const wins = drawn || motor || mode === "deletion without a plan";
      const keep = !wins && quick;
      assert.strictEqual(state?.estimate?.modelId, keep ? "quick" : undefined);
      assert.strictEqual(yield* Deferred.isDone(released), wins && quick);
      assert.strictEqual(
        state?.result?.coverage?.sizes.find((s) => s.name === (motor ? "pinGap" : "thk"))?.drawn,
        drawn,
      );
      assert.strictEqual(state?.result?.partly?.modelId, wins ? "partial" : undefined);
      assert.strictEqual(world.saved.get(mine)?.modelId, wins ? "partial" : undefined);
      assert.isUndefined((yield* world.rebuilds.current(input)).estimate);
    }),
  ),
);

// A second Enter can reach the estimate stream before the worker sees the edit.
// Dropping the first estimate in that gap looks like a rejection to the viewer.
it.live.each(["building", "finished", "withdrawn", "superseded", "missed"])(
  "a second Enter while the estimate is %s",
  (phase) =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
          robot: true,
          variableTables: [
            studioTable(width, ["thk", "36 in", "0.9144 meter"], ["gap", "4 mm", "0.004 meter"]),
            ownTable(),
          ],
          estimate: () => Effect.succeed({ file: new Uint8Array([1]), boxes: new Map() }),
        });
        world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
        yield* world.onshapeHas(other);
        const input = { threadId: mine };
        const initial = yield* world.mirror.readDraft(input);
        world.showStudio(initial.manifest!.source);
        const status = yield* SubscriptionRef.make<CadLocalRebuild>({
          rebuilding: null,
          result: null,
        });
        const records: CadLocalRebuild[] = [];
        const released: string[] = [];
        const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
        let issued = 0;
        yield* world.rebuilds
          .withEstimates(input, SubscriptionRef.changes(status), () =>
            Effect.sync(() => {
              const modelId = "estimate-" + ++issued;
              return { modelId, relativeUrl: "/temp", release: () => released.push(modelId) };
            }),
          )
          .pipe(
            Stream.runForEach((state) => {
              records.push(state);
              return SubscriptionRef.set(seen, state);
            }),
            Effect.forkScoped,
          );
        const until = (revision: number | undefined) =>
          SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => !!s && s.estimate?.draftRevision === revision),
            Stream.runHead,
            Effect.timeout("3 seconds"),
          );
        yield* until(undefined);
        yield* setValues(world, { thk: "54 in" });
        const first = initial.revision + 1;
        yield* SubscriptionRef.set(status, { rebuilding: first, result: null });
        yield* until(first);
        if (phase === "superseded") {
          yield* SubscriptionRef.set(status, {
            rebuilding: first,
            result: null,
            preview: {
              _tag: "ready",
              draftRevision: first,
              modelId: "checked",
              batchId: CadBatchId.make("exact"),
              featureIds: {},
            },
          });
          yield* until(undefined);
          assert.deepEqual(released, ["estimate-1"]);
          yield* setValues(world, { thk: "54 in", gap: "8 mm" });
          yield* SubscriptionRef.set(status, {
            rebuilding: null,
            result: {
              draftRevision: first + 1,
              features: [],
              leftOut: [],
              stop: null,
              modelId: null,
              coverage: {
                source: initial.manifest!.source,
                features: [],
                sizes: ["thk", "gap"].map((name) => ({ elementId: SIZES, name, drawn: false })),
              },
            },
          });
          yield* SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => s?.result?.draftRevision === first + 1),
            Stream.runHead,
            Effect.timeout("3 seconds"),
          );
          assert.isUndefined(records.at(-1)?.retained);
          return;
        }
        const previous: CadLocalRebuild =
          phase !== "finished" && phase !== "missed"
            ? { rebuilding: first, result: null }
            : {
                rebuilding: null,
                result: {
                  draftRevision: first,
                  features: [],
                  leftOut: [],
                  stop: null,
                  modelId: phase === "missed" ? null : "incomplete",
                  coverage: {
                    source: initial.manifest!.source,
                    features: [],
                    sizes: [{ elementId: SIZES, name: "thk", drawn: false }],
                  },
                },
              };
        if (previous.result) {
          yield* SubscriptionRef.set(status, previous);
          yield* SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => s?.result?.draftRevision === first),
            Stream.runHead,
            Effect.timeout("3 seconds"),
          );
          if (phase === "missed") {
            assert.strictEqual(records.at(-1)?.estimate?.modelId, "estimate-1");
            assert.deepEqual(released, []);
            yield* SubscriptionRef.set(status, {
              rebuilding: null,
              result: {
                ...previous.result,
                modelId: "corrected",
                coverage: {
                  source: initial.manifest!.source,
                  features: [],
                  sizes: [{ elementId: SIZES, name: "thk", drawn: true }],
                },
              },
            });
            yield* until(undefined);
            assert.strictEqual(records.at(-1)?.result?.modelId, "corrected");
            assert.deepEqual(released, ["estimate-1"]);
            return;
          }
          assert.isUndefined(records.at(-1)?.estimate);
          assert.deepEqual(released, ["estimate-1"]);
        }
        records.length = 0;
        yield* setValues(world, { thk: "60 in" });
        yield* SubscriptionRef.set(status, {
          ...previous,
          preview: { _tag: "building", draftRevision: first },
        });
        yield* SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => s?.preview?._tag === "building"),
          Stream.runHead,
          Effect.timeout("3 seconds"),
        );
        if (previous.result) {
          assert.isUndefined(records.at(-1)?.estimate);
          assert.strictEqual(records.at(-1)?.result?.modelId, "incomplete");
        } else {
          assert.deepEqual(released, []);
          assert.strictEqual(records.at(-1)?.estimate?.draftRevision, first);
        }
        if (phase === "withdrawn") {
          yield* SubscriptionRef.set(status, {
            ...previous,
            preview: {
              _tag: "ready",
              draftRevision: first,
              modelId: "checked",
              batchId: CadBatchId.make("exact"),
              featureIds: {},
            },
          });
          yield* until(undefined);
          assert.deepEqual(released, ["estimate-1"]);
          return;
        }
        yield* SubscriptionRef.set(status, { rebuilding: first + 1, result: null });
        yield* until(first + 1);
        assert.deepEqual(released, ["estimate-1"]);
        for (const state of records) {
          if (state.rebuilding !== first + 1)
            assert.strictEqual(state.estimate?.draftRevision, previous.result ? undefined : first);
        }
      }),
    ),
);

const plateFeature = Schema.decodeUnknownSync(OnshapeFeature);

// Closed outlines in mm for two solids from one extrusion. The frame's
// bounding box contains the block even when their spatial order changes.
const frameAndBlock = (right: number, left: number, end: number) => {
  const loop = (id: string, points: readonly [number, number][]) =>
    points.map(([x, y], i) => {
      const [nextX, nextY] = points[(i + 1) % points.length]!;
      const length = Math.hypot(nextX - x, nextY - y);
      const entityId = id + i;
      return {
        ...plateSketch.entities[0]!,
        entityId,
        startPointId: entityId + ".start",
        endPointId: entityId + ".end",
        endParam: length / 1000,
        geometry: {
          btType: "BTCurveGeometryLine-117",
          pntX: x / 1000,
          pntY: y / 1000,
          dirX: (nextX - x) / length,
          dirY: (nextY - y) / length,
        },
      };
    });
  return plateFeature({
    ...plateSketch,
    featureId: "pairSketch",
    constraints: [],
    entities: [
      ...loop("frame", [
        [-40, -25],
        [right, -25],
        [right, 25],
        [right - 5, 25],
        [right - 5, -20],
        [-35, -20],
        [-35, 25],
        [-40, 25],
      ]),
      ...loop("block", [
        [left, -5],
        [end, -5],
        [end, 5],
        [left, 5],
      ]),
    ],
  });
};

it.live.each(
  ["synced", "draft"].flatMap((source) => ["block", "frame"].map((part) => ({ source, part }))),
)(
  "does not transfer the $source $part name when the block and frame exchange numbers",
  ({ source, part }) =>
    run(
      Effect.gen(function* () {
        const moving = part === "block";
        const sketch = frameAndBlock(40, moving ? 2 : -4, 12);
        const extrude = plateFeature(blocks("pair", "Pair", [0])[1]);
        const base =
          source === "synced"
            ? [sketch, extrude]
            : blocks("seed", "Seed", [0.2]).map((f) => plateFeature(f));
        const world = yield* startWorld(
          [
            [mine, base],
            [other, base],
          ],
          { atEnd: true },
        );
        yield* world.rebuild(other);
        yield* world.onshapeHas(other);
        if (source === "draft")
          yield* world.edit(mine, [
            addLast(sketch, base.at(-1)!.featureId),
            addLast(extrude, sketch.featureId),
          ]);
        yield* world.rebuild();
        const draft = yield* world.mirror.readDraft({ threadId: mine });
        const pair = () =>
          looksIn(
            readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header,
            draft.workingFeatures.map((f) => f.featureId),
          ).filter((l) => l.madeBy === extrude.featureId);
        const target = pair().find((l) => Math.round(l.given.min[0] * 1000) === (moving ? 2 : -40));
        assert.isDefined(target);
        yield* world.mirror.updateDraft(
          {
            threadId: mine,
            revision: draft.revision,
            operations: [],
            partLooks: [{ ...target!, name: part }],
          },
          "user",
        );
        yield* world.rebuild();
        assert.strictEqual(pair().find((l) => l.name === part)?.nth, target!.nth);

        const feature = moving ? frameAndBlock(40, -12, -2) : frameAndBlock(60, -4, 12);
        yield* world.edit(mine, [{ _tag: "update-feature", feature }]);
        const result = yield* world.rebuild();
        assert.isDefined(result.modelId);
        const after = pair();
        assert.deepEqual(
          after
            .toSorted((a, b) => a.given.min[0] - b.given.min[0])
            .map(({ given, name }) => [
              Math.round(given.min[0] * 1000),
              Math.round(given.max[0] * 1000),
              name,
            ]),
          moving
            ? [
                [-40, 40, "Pair"],
                [-12, -2, "Pair"],
              ]
            : [
                [-40, 60, "Pair"],
                [-4, 12, "Pair"],
              ],
        );
        assert.strictEqual(result.coverage?.looks?.[0]?.drawn, false);
      }),
    ),
);

const plateRow = (count: string, flipped = false) =>
  decodeFeature({
    btType: "BTMFeature-134",
    featureId: "row",
    featureType: "linearPattern",
    name: "Row",
    parameters: [
      {
        btType: "BTMParameterEnum-145",
        enumName: "PatternType",
        value: "PART",
        parameterId: "patternType",
      },
      {
        btType: "BTMParameterEnum-145",
        enumName: "NewBodyOperationType",
        value: "NEW",
        parameterId: "operationType",
      },
      ...(flipped
        ? [{ btType: "BTMParameterBoolean-144", parameterId: "oppositeDirection", value: true }]
        : []),
      bodyPick("entities", madeBy(withoutSizes[1]!.featureId)),
      bodyPick("directionOne", 'qCreatedBy(makeId("Right"), EntityType.FACE)'),
      { btType: "BTMParameterQuantity-147", parameterId: "distance", expression: "#gap" },
      {
        btType: "BTMParameterQuantity-147",
        parameterId: "instanceCount",
        isInteger: true,
        expression: count,
      },
    ],
  });

it.live.each(
  ["whole", "partial"].flatMap((mode) =>
    ["thickness", "count", "spacing", "direction", "draft thickness"].map((change) => ({
      mode,
      change,
    })),
  ),
)(
  "tracks a name and color on a row of plates in a $mode drawing after changing $change",
  ({ mode, change }) =>
    run(
      Effect.gen(function* () {
        const row = plateRow("3");
        const panel = [...withoutSizes.slice(0, 2), row];
        const base = change === "draft thickness" ? panel.slice(0, 2) : panel;
        const cut = decodeFeature({ ...custom("cut"), featureType: "external", parameters: [] });
        const world = yield* startWorld(
          [
            [mine, mode === "partial" ? [...base, cut] : base],
            [other, base],
          ],
          {
            atEnd: true,
            variableTables: [
              studioTable(width, ["thk", "12 mm", "0.012 meter"], ["gap", "200 mm", "0.2 meter"]),
              ownTable(),
            ],
          },
        );
        yield* world.rebuild(other);
        // Synced ids are independent of the local engine's ids.
        const bytes = Buffer.from(world.saved.get(other)!.bytes, "base64");
        const { parts, bodyQueries } = readShapeFile(bytes).header;
        const ids = new Map(parts.map((part, i) => [part.partId, "synced-" + i]));
        const syncedId = (id: string) => ids.get(id) ?? id;
        const synced = withPartDetails(
          bytes,
          (p) => ({ ...p, partId: syncedId(p.partId) }),
          bodyQueries && {
            ...bodyQueries,
            solids: bodyQueries.solids.map(syncedId),
            createdBy: Object.fromEntries(
              Object.entries(bodyQueries.createdBy).map(([maker, bodies]) => [
                maker,
                bodies.map(syncedId),
              ]),
            ),
          },
        );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(yield* world.onshapeHasText(""), synced);
        if (change === "draft thickness")
          yield* world.edit(mine, [addLast(row, base.at(-1)!.featureId)]);
        const plates = () =>
          looksIn(
            readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header,
            panel.map((f) => f.featureId),
          );
        const color = [207, 4, 5] as const;
        const name = Effect.fnUntraced(function* (nth: number) {
          yield* world.rebuild();
          const look = plates().find((l) => l.madeBy === row.featureId && l.nth === nth);
          assert.isDefined(look);
          const { revision } = yield* world.mirror.readDraft({ threadId: mine });
          yield* world.mirror.updateDraft(
            {
              threadId: mine,
              revision,
              operations: [],
              partLooks: [{ ...look!, name: "Outer", color }],
            },
            "user",
          );
        });
        const check = Effect.fnUntraced(function* (nth: number | null) {
          const result = yield* world.rebuild();
          assert.strictEqual(!!result.modelId, mode === "whole");
          const targets = plates().filter((l) => l.name === "Outer" || l.color?.[0] === color[0]);
          assert.deepEqual(
            targets.map((l) => [l.madeBy, l.nth, l.name, l.color]),
            nth === null ? [] : [[row.featureId, nth, "Outer", color]],
          );
          assert.strictEqual(result.coverage?.looks?.[0]?.drawn, nth !== null);
          if (change === "draft thickness" && mode === "whole")
            assert.strictEqual(result.ownParts?.find((p) => p.nth === nth)?.look?.name, "Outer");
        });
        if (change === "direction") {
          yield* name(0);
          yield* world.edit(mine, [{ _tag: "update-feature", feature: plateRow("3", true) }]);
          yield* check(null);
          yield* world.edit(mine, [{ _tag: "update-feature", feature: row }]);
          yield* check(0);
        } else if (change === "count") {
          yield* name(1);
          yield* world.edit(mine, [{ _tag: "update-feature", feature: plateRow("4") }]);
          yield* check(1);
          yield* name(2);
          yield* check(2);
          yield* setValues(world, { thk: "20 mm" });
          yield* check(2);
          yield* world.edit(mine, [{ _tag: "update-feature", feature: row }]);
          yield* check(null);
        } else if (change === "spacing") {
          // Copy two now occupies the old box of copy one, and conversely on reset.
          yield* name(0);
          yield* setValues(world, { gap: "100 mm" });
          yield* check(null);
          yield* name(1);
          yield* check(1);
          yield* setValues(world, {});
          yield* check(null);
        } else {
          yield* name(1);
          yield* setValues(world, { thk: "20 mm" });
          yield* check(1);
          yield* name(1);
          yield* check(1);
          yield* setValues(world, {});
          yield* check(1);
        }
      }),
    ),
);

it.live("keeps a name given at a changed thickness when the size is restored", () =>
  run(
    Effect.gen(function* () {
      const cut = decodeFeature({ ...custom("cut"), featureType: "external", parameters: [] });
      const panel = withoutSizes.slice(0, 2);
      const world = yield* startWorld(
        [
          [mine, [...panel, cut]],
          [other, panel],
        ],
        {
          atEnd: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      yield* setValues(world, { thk: "20 mm" });
      yield* world.rebuild();
      const header = () =>
        readShapeFile(Buffer.from(world.saved.get(mine)!.bytes, "base64")).header;
      const [look] = looksIn(
        header(),
        panel.map((f) => f.featureId),
      );
      const { revision } = yield* world.mirror.readDraft({ threadId: mine });
      yield* world.mirror.updateDraft(
        { threadId: mine, revision, operations: [], partLooks: [{ ...look!, name: "Core" }] },
        "user",
      );
      yield* world.rebuild();
      yield* setValues(world, {});
      const restored = yield* world.rebuild();
      assert.isTrue(restored.coverage?.looks?.[0]?.drawn);
      assert.strictEqual(header().parts[0]?.name, "Core");
    }),
  ),
);

// The saved deletion must not look verified in the quick picture or in
// any frame between that picture and the worker's resized plate.
it.live("keeps a saved deletion unchecked from the height estimate through the rebuild", () =>
  run(
    Effect.gen(function* () {
      const panel = withoutSizes.slice(0, 2);
      const fixed = decodeFeature({
        btType: "BTMFeature-134",
        featureId: "fixed",
        featureType: "importDerived",
        name: "Imported",
        parameters: [],
      });
      const cut = decodeFeature({
        ...custom("cut"),
        featureType: "external",
        parameters: [bodyPick("entities", madeBy("fixed"))],
      });
      const fs = yield* FileSystem.FileSystem;
      const world = yield* startWorld(
        [
          [mine, [...panel, fixed, cut]],
          [other, panel],
        ],
        {
          robot: true,
          atEnd: true,
          variableTables: [
            studioTable(
              width,
              ["height", "1000 mm", "1 meter"],
              ["thk", "#height * 0.012", "0.012 meter"],
            ),
            ownTable(),
          ],
          estimate: (input) =>
            fs.readFile(input.path).pipe(
              Effect.orDie,
              Effect.map((file) =>
                fullEstimate(file, input.value, input.target, {
                  ...input,
                  ...estimateContext(input.target),
                }),
              ),
            ),
        },
      );
      yield* world.rebuild(other);
      const from = readShapeFile(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const part = from.header.parts[0]!;
      const model = readShapeFile(estimateModel());
      const file = joinParts([
        { from, part },
        ...model.header.parts.map((part) => ({ from: model, part })),
      ])!;
      const bytes = withPartDetails(
        file,
        (p) => ({
          ...p,
          isSolid: true,
          ...(p.partId === "post" && { faceFeatureIds: [[cut.featureId]] }),
        }),
        {
          solids: [part.partId, "fixed", "post", "bar", "cap"],
          createdBy: { [panel[1]!.featureId]: [part.partId], fixed: ["fixed"] },
        },
      );
      world.saved.delete(other);
      yield* fs.writeFile(
        yield* world.onshapeHasText(
          "",
          NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        ),
        bytes,
      );
      const remove = removeBodies(
        `qClosestTo(qBodyType(${madeBy("fixed")},BodyType.SOLID),vector(0,0,0)*meter)`,
      );
      yield* world.edit(mine, [addLast(remove, cut.featureId)]);
      const input = { threadId: mine };
      const [look] = looksIn(
        from.header,
        panel.map((f) => f.featureId),
      );
      const post = looksIn(readShapeFile(bytes).header, [cut.featureId]).find(
        (l) => l.madeBy === cut.featureId,
      )!;
      yield* world.mirror.updateDraft(
        {
          ...input,
          revision: (yield* world.mirror.readDraft(input)).revision,
          operations: [],
          partLooks: [
            { ...look!, name: "Top" },
            { ...post, name: "Post" },
          ],
        },
        "user",
      );
      const initial = yield* world.mirror.readDraft(input);
      world.showStudio(initial.manifest!.source);
      const ready = yield* Deferred.make<void>();
      const issued = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      let estimatePost: string | undefined;
      const frames: CadLocalRebuild[] = [];
      yield* world.rebuilds
        .withEstimates(input, world.rebuilds.watch(input), (file) =>
          Effect.sync(() => {
            estimatePost = readShapeFile(file).header.parts.find((p) => p.partId === "post")?.name;
            assert.strictEqual(
              readShapeFile(file).header.parts.find((p) => p.partId === part.partId)?.name,
              "Top",
            );
            return { modelId: "quick", relativeUrl: "/temp", release: () => {} };
          }),
        )
        .pipe(
          Stream.runForEach((state) => {
            if (state.estimate || frames.length) frames.push(state);
            if (state.estimate) return Deferred.succeed(issued, undefined);
            if (state.rebuilding === null && state.result)
              return Deferred.succeed(
                state.result.draftRevision === initial.revision ? ready : done,
                undefined,
              );
            return Effect.void;
          }),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"));
      world.beforeSave(Deferred.await(issued));
      yield* setValues(world, { height: "1250 mm" });
      yield* Deferred.await(done).pipe(
        Effect.timeout("10 seconds"),
        Effect.ensuring(Deferred.succeed(issued, undefined)),
      );
      assert.strictEqual(frames[0]?.estimate?.modelId, "quick");
      assert.isDefined(frames.at(-1)?.result?.partly);
      assert.strictEqual(estimatePost, "Post");
      for (const frame of frames) {
        const coverage =
          frame.estimate?.coverage ??
          frame.partPicture?.result.coverage ??
          frame.retained?.coverage ??
          frame.result?.coverage;
        assert.isTrue(coverage?.looks?.[0]?.drawn);
        assert.isTrue(coverage?.looks?.[1]?.drawn);
        const deletion = coverage?.features.find((f) => f.featureId === remove.featureId);
        assert.isTrue(deletion?.drawn);
        assert.isTrue(deletion?.unchecked);
        assert.include(deletion?.reason ?? "", "Delete");
      }
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

// The first height can arrive before the opening comparison finishes.
// The estimate must prove both removals and use the restored side.
it.live.each(["delete", "suppress and trim"])(
  "estimates height on the restored side (%s)",
  (mode) =>
    run(
      Effect.gen(function* () {
        const fixed = decodeFeature({
          featureId: "fixed",
          featureType: "importDerived",
          name: "Imported",
        });
        const pair = reverseSolids.map((f) => resolved(f, "post", "bar", "cap"));
        const base = [...estimateContext(1.25).features, fixed, ...pair];
        const file = withPartDetails(estimateModel(), (p) => ({ ...p, isSolid: true }), {
          solids: ["fixed", "bar", "post", "cap"],
          createdBy: { fixed: ["fixed"] },
        });
        const copies = ["local:copy:0", "local:copy:1", "local:copy:2"];
        const mirrored = withPartDetails(previewBodies(file, reverseSolids)!.file, (p) => p, {
          solids: ["fixed", ...copies],
          createdBy: { fixed: ["fixed"], copy: copies, remove: [] },
        });
        const world = yield* startWorld([[mine, base]], {
          robot: true,
          atEnd: true,
          variableTables: [
            studioTable(["height", "1000 mm", "1 meter"], ["seat", "960 mm", "0.96 meter"]),
            ownTable(),
          ],
        });
        world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFile(yield* world.onshapeHasText(""), mirrored);
        const input = { threadId: mine };
        const before = yield* world.mirror.readDraft(input);
        world.showStudio(before.manifest!.source);
        const seen = yield* Deferred.make<CadLocalRebuild>();
        const ready = yield* Deferred.make<void>();
        const status = yield* SubscriptionRef.make<CadLocalRebuild>({
          rebuilding: null,
          result: null,
        });
        const pictures: Uint8Array[] = [];
        yield* world.rebuilds
          .withEstimates(input, SubscriptionRef.changes(status), (bytes) => {
            pictures.push(bytes);
            return Effect.succeed({
              modelId: "estimate",
              relativeUrl: "/temp",
              release: () => {},
            });
          })
          .pipe(
            Stream.runForEach((s) =>
              s.estimate ? Deferred.succeed(seen, s) : Deferred.succeed(ready, undefined),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"));
        const operations = pair.map((feature): CadOperation =>
          mode === "delete"
            ? { _tag: "delete-feature", featureId: feature.featureId }
            : { _tag: "update-feature", feature: { ...feature, suppressed: true } },
        );
        if (mode !== "delete")
          operations.push(
            addLast(
              decodeFeature({ ...removeBodies(madeBy("fixed")), featureId: "trim" }),
              pair[1]!.featureId,
            ),
          );
        const { revision } = yield* world.mirror.updateDraft(
          {
            ...input,
            revision: before.revision,
            operations,
            variableChanges: [{ elementId: SIZES, name: "height", expression: "1250 mm" }],
          },
          "user",
        );
        yield* SubscriptionRef.set(status, { rebuilding: revision, result: null });
        const state = yield* Deferred.await(seen).pipe(Effect.timeout("10 seconds"));
        assert.strictEqual(state.estimate?.draftRevision, revision);
        assert.deepEqual(
          state.estimate?.coverage?.features.map((f) => f.drawn),
          operations.map(() => true),
        );
        assert.isTrue(state.estimate?.coverage?.sizes[0]?.drawn);
        const { header } = readShapeFile(pictures.at(-1)!);
        assert.closeTo(header.bounds.max[2], 1.35, 1e-6);
        assert.closeTo(header.bounds.min[0], 0, 1e-6);
        assert.deepEqual(
          header.parts.map((p) => p.partId),
          [...(mode === "delete" ? ["fixed"] : []), ...copies.map((id) => "restored:" + id)],
        );
        assert.strictEqual(world.onshapeCalls(), 0);
      }),
    ),
);

// A first save can include a formula and new features the estimate cannot
// draw. Undo must make the same save eligible again, even after a full result.
it.live("estimates the first height with a mirror and names the missing edits after redo", () =>
  run(
    Effect.gen(function* () {
      const base = [
        ...estimateContext(1.25).features,
        decodeFeature({ featureId: "fixed", featureType: "importDerived", name: "Imported" }),
      ];
      const file = withPartDetails(estimateModel(), (p) => ({ ...p, isSolid: true }), {
        solids: ["fixed", "bar", "post", "cap"],
        createdBy: { fixed: ["fixed"] },
      });
      const world = yield* startWorld([[mine, base]], {
        robot: true,
        atEnd: true,
        variableTables: [
          studioTable(["height", "1000 mm", "1 meter"], ["seat", "960 mm", "0.96 meter"]),
          ownTable(),
        ],
        estimate: (input) =>
          Effect.sync(() => fullEstimate(file, input.value, input.target, input)),
      });
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHasText("");
      const input = { threadId: mine };
      const initial = yield* world.mirror.readDraft(input);
      world.showStudio(initial.manifest!.source);
      const status = yield* SubscriptionRef.make<CadLocalRebuild>({
        rebuilding: null,
        result: null,
      });
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      const pictures: Uint8Array[] = [];
      yield* world.rebuilds
        .withEstimates(input, SubscriptionRef.changes(status), (bytes) => {
          pictures.push(bytes);
          return Effect.succeed({ modelId: "estimate", relativeUrl: "/temp", release: () => {} });
        })
        .pipe(
          Stream.runForEach((state) => SubscriptionRef.set(seen, state)),
          Effect.forkScoped({ startImmediately: true }),
        );
      const until = (matches: (state: CadLocalRebuild) => boolean) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => !!s && matches(s)),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("3 seconds"),
        );
      yield* until(() => true);
      const pattern = decodeFeature({
        featureId: "rows",
        name: "Rows",
        featureType: "linearPattern",
        parameters: [{ parameterId: "patternType", value: "PART" }],
      });
      yield* world.edit(mine, [
        addLast(mirrorOf(otherSolids), base.at(-1)!.featureId),
        addLast(reverseSolids[1]!, reflect.featureId),
      ]);
      const before = yield* world.mirror.readDraft(input);
      const values = { height: "1250 mm", seat: "#height - 20 mm" };
      for (const redo of [false, true]) {
        const draft = yield* world.mirror.readDraft(input);
        const { revision } = yield* world.mirror.updateDraft(
          {
            ...input,
            revision: draft.revision,
            operations: [
              addLast(custom("insert"), base[0]!.featureId),
              addLast(pattern, base.at(-1)!.featureId),
            ],
            variableChanges: Object.entries(values).map(([name, expression]) => ({
              elementId: SIZES,
              name,
              expression,
            })),
          },
          "user",
        );
        yield* SubscriptionRef.set(status, { rebuilding: revision, result: null });
        const quick = (yield* until((s) => s.estimate?.draftRevision === revision))!.estimate!;
        const { header } = readShapeFile(pictures.at(-1)!);
        assert.closeTo(header.bounds.max[2], 1.35, 1e-6);
        assert.closeTo(header.bounds.min[0], -0.1, 1e-6);
        assert.deepEqual(
          quick.coverage?.features.map((f) => [f.name, f.drawn]),
          [
            ["Someone's feature", false],
            ["Rows", false],
            ["Mirror", true],
            ["Delete", true],
          ],
        );
        assert.deepEqual(
          quick.coverage?.sizes.map((s) => [s.name, s.drawn]),
          [
            ["height", true],
            ["seat", false],
          ],
        );
        yield* SubscriptionRef.set(status, {
          rebuilding: null,
          result: {
            draftRevision: revision,
            features: [],
            leftOut: [],
            stop: null,
            modelId: "exact",
          },
        });
        assert.isUndefined((yield* until((s) => s.result?.modelId === "exact"))?.estimate);
        if (redo) break;
        const changed = yield* world.mirror.readDraft(input);
        yield* world.mirror.updateDraft(
          {
            ...input,
            revision,
            operations: diffFeatures(changed.workingFeatures, before.workingFeatures),
            variableChanges: before.variableChanges,
          },
          "user",
        );
      }
    }),
  ),
);

// A checked preview clears the subscription's previous local drawing.
// An earlier cut still counts. A new mirror outside the trailing body
// operations must also prevent an estimate on the wrong side.
it.live.each(["checked cut", "inserted mirror", "earlier pattern", "rank + add", "rank + size"])(
  "never estimates away an edit (%s)",
  (scenario) =>
    run(
      Effect.gen(function* () {
        const base = withoutSizes.slice(0, 2);
        const ranked = scenario.startsWith("rank +");
        const attempts: number[] = [];
        const world = yield* startWorld([[mine, base]], {
          puppet: true,
          robot: true,
          atEnd: true,
          variableTables: [studioTable(width, ["height", "1000 mm", "1 meter"]), ownTable()],
          estimate: (input) => {
            const { target, edits } = input;
            attempts.push(target);
            if (ranked) {
              const file = withPartDetails(estimateModel(), (p) => ({ ...p, isSolid: true }));
              return Effect.succeed(
                fullEstimate(file, 1, 1.25, { ...input, ...estimateContext(1.25) }),
              );
            }
            return Effect.succeed({
              file: new Uint8Array([1]),
              boxes: new Map(),
              omitted: edits?.map((f) => f.featureId) ?? [],
            });
          },
        });
        const input = { threadId: mine };
        world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
        yield* world.onshapeHasText("");
        if (scenario === "checked cut" || scenario === "earlier pattern") {
          const earlier =
            scenario === "checked cut"
              ? decodeFeature({ featureId: "cut", name: "Cut", featureType: "extrude" })
              : decodeFeature({
                  featureId: "pattern",
                  name: "Pattern",
                  featureType: "linearPattern",
                  parameters: [{ parameterId: "patternType", value: "PART" }],
                });
          yield* world.edit(mine, [addLast(earlier, base[1]!.featureId)]);
        }
        const before = yield* world.mirror.readDraft(input);
        world.showStudio(before.manifest!.source);
        const checked = {
          _tag: "ready" as const,
          draftRevision: before.revision,
          modelId: "checked",
          batchId: CadBatchId.make("exact"),
          featureIds: {},
        };
        const started = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const issued: number[] = [];
        const states = world.rebuilds
          .watch(input)
          .pipe(Stream.map((s) => ({ ...s, preview: checked })));
        yield* world.rebuilds
          .withEstimates(input, states, () =>
            Effect.succeed({ modelId: "estimate", relativeUrl: "/temp", release: () => {} }),
          )
          .pipe(
            Stream.runForEach((s) => {
              if (s.estimate) issued.push(s.estimate.draftRevision);
              if (s.rebuilding !== null || !s.result) return Effect.void;
              return Deferred.succeed(
                s.result.draftRevision === before.revision ? started : done,
                undefined,
              );
            }),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
        const operations: CadOperation[] = [];
        if (scenario === "inserted mirror") operations.push(addLast(reflect, base[0]!.featureId));
        if (ranked) {
          const added = decodeFeature({
            featureId: "added",
            featureType: "extrude",
            name: "New extrude",
          });
          const after = base[1]!.featureId;
          if (scenario === "rank + add") operations.push(addLast(added, after));
          operations.push(
            addLast(
              removeBodies("qFarthestAlong(qAllSolidBodies(),vector(0,0,1))"),
              scenario === "rank + add" ? added.featureId : after,
            ),
          );
        }
        yield* world.mirror.updateDraft(
          {
            ...input,
            revision: before.revision,
            operations,
            variableChanges: [
              { elementId: SIZES, name: "width", expression: "90 mm" },
              ...(scenario === "rank + size"
                ? [{ elementId: SIZES, name: "height", expression: "1250 mm" }]
                : []),
            ],
          },
          "user",
        );
        yield* Deferred.await(done).pipe(Effect.timeout("5 seconds"));
        if (scenario === "checked cut" || scenario === "inserted mirror")
          assert.deepEqual(attempts, []);
        if (ranked) assert.isNotEmpty(attempts);
        assert.deepEqual(issued, []);
      }),
    ),
);

// An earlier size can move a body even when the worker cannot prove which
// size moved it. A synced-file estimate for the next size would move it back.
it.live("never estimates over another size or a changed base feature", () =>
  run(
    Effect.gen(function* () {
      const changes = { width: "90 mm", thk: "22 mm", gap: "8 mm" };
      const attempts: number[] = [];
      const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
        puppet: true,
        robot: true,
        variableTables: [
          studioTable(width, ["thk", "12 mm", "0.012 meter"], ["gap", "4 mm", "0.004 meter"]),
          ownTable(),
        ],
        estimate: ({ target }) => {
          attempts.push(target);
          return Effect.succeed({ file: new Uint8Array([1]), boxes: new Map() });
        },
      });
      const fs = yield* FileSystem.FileSystem;
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHasText("");
      const input = { threadId: mine };
      const draft = world.mirror.readDraft(input);
      const initial = yield* draft;
      world.showStudio(initial.manifest!.source);
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      const issued: number[] = [];
      yield* world.rebuilds
        .withEstimates(input, world.rebuilds.watch(input), () =>
          Effect.succeed({ modelId: "estimate", relativeUrl: "/temp", release: () => {} }),
        )
        .pipe(
          Stream.runForEach((state) => {
            if (state.estimate) issued.push(state.estimate.draftRevision);
            return SubscriptionRef.set(seen, state);
          }),
          Effect.forkScoped({ startImmediately: true }),
        );
      const settled = (revision: number) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => s?.rebuilding === null && s.result?.draftRevision === revision),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("5 seconds"),
        );
      yield* settled(initial.revision);
      const save = Effect.fnUntraced(function* (values: Record<string, string>) {
        const modelId = Object.keys(values).join("-");
        yield* fs.writeFileString(
          world.worker + ".partial",
          JSON.stringify({ modelId, drawnVariables: [] }),
        );
        yield* setValues(world, values);
        const state = yield* settled((yield* draft).revision);
        assert.strictEqual(state?.result?.partly?.modelId, modelId);
      });
      for (const [a, first] of Object.entries(changes)) {
        yield* save({ [a]: first });
        attempts.length = 0;
        issued.length = 0;
        for (const [b, second] of Object.entries(changes)) {
          if (a === b) continue;
          yield* save({ [b]: second, [a]: first });
          assert.deepEqual(attempts, [], a + " then " + b);
          assert.deepEqual(issued, []);
        }
      }
      yield* world.edit(mine, [{ _tag: "delete-feature", featureId: withoutSizes[1]!.featureId }]);
      yield* setValues(world, { thk: "25 mm" });
      yield* settled((yield* draft).revision);
      assert.deepEqual(attempts, []);
      assert.deepEqual(issued, []);
    }),
  ),
);

// An incomplete first pass must not expose the previous size between the
// estimate and the strict result. A later edit may still retain that result.
it.live("keeps the final partial drawing after the early pass could not publish it", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
        puppet: true,
        robot: true,
        variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        estimate: ({ target }) =>
          Effect.succeed(
            target === 0.022 || target === 0.095
              ? { file: new Uint8Array([1]), boxes: new Map() }
              : null,
          ),
      });
      const fs = yield* FileSystem.FileSystem;
      const partial = (modelId: string, drawnVariables: string[]) =>
        fs.writeFileString(world.worker + ".partial", JSON.stringify({ modelId, drawnVariables }));
      yield* partial("previous", []);
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHasText("");
      const input = { threadId: mine };
      const draft = world.mirror.readDraft(input);
      const initial = yield* draft;
      world.showStudio(initial.manifest!.source);
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      const frames: CadLocalRebuild[] = [];
      const issued = yield* Deferred.make<void>();
      const resized = yield* Deferred.make<void>();
      yield* world.rebuilds
        .withEstimates(input, world.rebuilds.watch(input), () =>
          Effect.succeed({ modelId: "estimate", relativeUrl: "/temp", release: () => {} }),
        )
        .pipe(
          Stream.runForEach((state) => {
            if (state.estimate) {
              const drewWidth = state.estimate.coverage?.sizes.some(
                (s) => s.name === "width" && s.drawn,
              );
              Deferred.doneUnsafe(drewWidth ? resized : issued, Exit.void);
            }
            if (state.estimate || frames.length) frames.push(state);
            return SubscriptionRef.set(seen, state);
          }),
          Effect.forkScoped({ startImmediately: true }),
        );
      const settled = (revision: number) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => s?.rebuilding === null && s.result?.draftRevision === revision),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("5 seconds"),
        );
      yield* settled(initial.revision);
      yield* setValues(world, { width: "90 mm" });
      const previous = yield* settled((yield* draft).revision);
      assert.strictEqual(previous?.result?.partly?.modelId, "previous");
      yield* partial("partial", ["thk_" + SIZES]);
      world.beforeSave(Deferred.await(issued));
      yield* setValues(world, { thk: "22 mm" });
      const first = yield* settled((yield* draft).revision);
      assert.strictEqual(first?.result?.partly?.modelId, "partial");
      assert.isUndefined(first?.estimate);
      assert.strictEqual(frames[0]?.estimate?.modelId, "estimate");
      assert.deepEqual(
        frames.map((s) => s.estimate?.modelId ?? s.result?.partly?.modelId),
        ["estimate", "partial"],
      );
      yield* fs.remove(world.worker + ".partial");
      yield* setValues(world, { thk: "23 mm" });
      const next = yield* settled((yield* draft).revision);
      assert.isUndefined(next?.result?.partly);
      assert.strictEqual(next?.retained?.modelId, "partial");
      assert.isFalse(next?.retained?.coverage.sizes[0]?.drawn);
      const picture = () => world.rebuilds.current(input, "picture");
      assert.strictEqual((yield* picture()).retained?.modelId, "partial");

      // An estimate replaces the retained pixels in the panel. Neither
      // the estimate nor the old drawing can stand in for a saved file.
      world.beforeDrop(Deferred.await(resized));
      yield* setValues(world, { width: "95 mm" });
      const last = yield* settled((yield* draft).revision);
      assert.isTrue(yield* Deferred.isDone(resized));
      assert.isUndefined(last?.result?.partly);
      assert.isUndefined(last?.retained);
      const agent = yield* picture();
      assert.isUndefined(agent.retained);
      assert.isUndefined(agent.result?.partly);
      assert.isNull(agent.result?.modelId);
    }),
  ),
);

it.live.each(["late", "signed-out"])(
  "retained drawing checks the current source on %s delivery",
  (mode) =>
    run(
      Effect.gen(function* () {
        const session = yield* SubscriptionRef.make<OnshapeSession>(signedIn);
        const release = yield* Deferred.make<void>();
        const world = yield* startWorld([[mine, [...withoutSizes.slice(0, 2), heel]]], {
          puppet: true,
          robot: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          loadFeatureStudios: true,
          bridge: {
            session: SubscriptionRef.changes(session),
            call: () => Deferred.await(release).pipe(Effect.as(studio)),
          },
        });
        const fs = yield* FileSystem.FileSystem;
        world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
        yield* world.onshapeHas(other);
        const input = { threadId: mine };
        const draft = world.mirror.readDraft(input);
        world.showStudio((yield* draft).manifest!.source);
        const seen = yield* world.watchForFile(".module");
        yield* world.rebuilds.watch(input).pipe(Stream.runDrain, Effect.forkScoped);
        if (mode === "signed-out") {
          yield* Deferred.succeed(release, undefined);
          yield* seen;
        }
        yield* setValues(world, { thk: "20 mm" });
        const first = yield* draft;
        yield* world.until(mine, (s) => s.result?.draftRevision === first.revision);
        if (mode === "late") {
          yield* Deferred.succeed(release, undefined);
          yield* seen;
          yield* world.until(mine, (s) => s.result?.draftRevision === first.revision);
        }
        yield* world.syncTables(mine, thicker, first.revision);
        world.checked((yield* draft).manifest!.source, null, false);
        if (mode === "signed-out") yield* SubscriptionRef.set(session, { _tag: "signed-out" });
        yield* setValues(world, { thk: "22 mm" });
        const next = yield* draft;
        yield* world.until(mine, (s) => s.result?.draftRevision === next.revision);
        assert.strictEqual(
          yield* fs.readFileString(world.worker + ".retained"),
          mode === "late" ? namespace : "none",
        );
      }),
    ),
);

// After Send the retained worker can finish without a publishable picture.
// Do not wait for the slower rebuild against the new reference to withdraw it.
it.live("an incomplete retained drawing withdraws the estimate before the strict pass", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
        puppet: true,
        robot: true,
        variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        estimate: () => Effect.succeed({ file: new Uint8Array([1]), boxes: new Map() }),
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(world.worker + ".incomplete", "");
      world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
      yield* world.onshapeHas(other);
      const input = { threadId: mine };
      const draft = world.mirror.readDraft(input);
      world.showStudio((yield* draft).manifest!.source);
      yield* setValues(world, { thk: "20 mm" });
      const first = yield* draft;
      const issued = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      yield* world.rebuilds
        .withEstimates(input, world.rebuilds.watch(input), () =>
          Effect.sync(() => {
            Deferred.doneUnsafe(issued, Exit.void);
            return {
              modelId: "temporary",
              relativeUrl: "/temp",
              release: () => Deferred.doneUnsafe(released, Exit.void),
            };
          }),
        )
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      yield* world.until(mine, (s) => s.result?.draftRevision === first.revision);
      yield* world.syncTables(mine, thicker, first.revision);
      world.checked((yield* draft).manifest!.source, null, false);
      yield* setValues(world, { thk: "22 mm" });
      const next = yield* draft;
      yield* Deferred.await(issued).pipe(Effect.timeout("5 seconds"));
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      world.afterShapesRead(
        Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(resume)),
      );
      yield* fs.writeFileString(world.worker + ".answer", "");
      yield* Effect.gen(function* () {
        yield* Deferred.await(reading).pipe(Effect.timeout("5 seconds"));
        assert.strictEqual((yield* world.rebuilds.current(input)).rebuilding, next.revision);
        yield* Deferred.await(released).pipe(Effect.timeout("2 seconds"));
      }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
    }),
  ),
);

// A link opens the studio alone. Its first edit after Send must still draw
// while the checked model is in flight, without becoming a feature verdict.
it.live(
  "draws a standalone size after Send before the exact reference, then withdraws it on Undo",
  () =>
    run(
      Effect.gen(function* () {
        const unknown = decodeFeature({
          ...custom("opaque"),
          featureType: "external",
          parameters: [],
        });
        const world = yield* startWorld(
          [
            [mine, [unknown, ...withoutSizes.slice(0, 2)]],
            [other, withoutSizes.slice(0, 2)],
          ],
          {
            robot: true,
            variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          },
        );
        yield* world.rebuild(other);
        yield* world.onshapeHas(other);
        const draft = world.mirror.readDraft({ threadId: mine });
        world.showStudio((yield* draft).manifest!.source);
        yield* setValues(world, { thk: "22 mm" });
        const earlier = yield* draft;
        const draws: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "CadLocalRebuilds.drawSize") draws.push(span);
            return span;
          },
        });
        const until = (isSo: (state: CadLocalRebuild) => boolean) =>
          world.until(mine, isSo).pipe(Effect.withTracer(tracer));
        yield* world.rebuilds
          .watch({ threadId: mine })
          .pipe(Stream.runDrain, Effect.withTracer(tracer), Effect.forkScoped);
        const before = yield* until(({ result }) => result?.draftRevision === earlier.revision);
        yield* setValues(world, { thk: "20 mm" });
        const first = yield* draft;
        yield* until(({ result }) => result?.draftRevision === first.revision);
        world.onshapeHasNone();
        world.waitForReference(true);
        yield* world.syncTables(mine, thicker, first.revision);
        world.checked((yield* draft).manifest!.source, null, false);
        yield* setValues(world, { thk: "22 mm" });
        const next = yield* draft;
        const state = yield* until(({ result }) => result?.draftRevision === next.revision);
        assert.isTrue(state.result?.referencePending);
        assert.isNull(state.result?.modelId);
        assert.isUndefined(state.afterSend);
        assert.deepInclude(state.partPicture, {
          source: next.manifest!.source,
          draftRevision: next.revision,
        });
        assert.notStrictEqual(
          state.partPicture?.result.partly?.modelId,
          world.saved.get(other)!.modelId,
        );
        assert.strictEqual(world.pictures(), 0);
        assert.isTrue(isResult(state.partPicture!.result));
        yield* setValues(world, { thk: "24 mm" });
        const later = yield* draft;
        const second = yield* until(
          (state) => state.partPicture?.result.draftRevision === later.revision,
        );
        assert.notStrictEqual(
          second.partPicture?.result.partly?.modelId,
          state.partPicture?.result.partly?.modelId,
        );
        assert.strictEqual(draws[0]?.attributes.get("repeated"), true);
        assert.strictEqual(state.partPicture?.modelId, before.result?.partly?.modelId);
        assert.strictEqual(draws[1]?.attributes.get("prepared"), true);
        yield* setValues(world, { thk: "22 mm" });
        const repeated = yield* draft;
        const again = yield* until(
          (state) => state.partPicture?.result.draftRevision === repeated.revision,
        );
        assert.strictEqual(again.partPicture?.modelId, state.partPicture?.modelId);
        assert.strictEqual(draws.at(-1)?.attributes.get("repeated"), true);
        yield* setValues(world, {});
        const undone = yield* draft;
        const clean = yield* until(
          (state) => !state.partPicture && state.result?.draftRevision !== repeated.revision,
        );
        assert.isUndefined(clean.partPicture);
        assert.deepEqual(undone.variableChanges, []);
      }),
    ),
);

// A Send can change a second studio. Its old mesh cannot follow the next size.
// With independent neighbours, a missing mesh still needs a verdict. Another
// chat opening a robot or a concurrent agent check cannot erase either result.
it.live.each(["shared", "unconfirmed", "stale", "independent", "clean"])(
  "kept drawing after Send with %s neighbour",
  (mode) =>
    run(
      Effect.gen(function* () {
        const unknown = decodeFeature({
          ...custom("opaque"),
          featureType: "external",
          parameters: [],
        });
        const world = yield* startWorld(
          [
            [mine, [unknown, ...withoutSizes.slice(0, 2)]],
            [other, withoutSizes.slice(0, 2)],
          ],
          {
            robot: true,
            variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          },
        );
        yield* world.rebuild(other);
        yield* world.onshapeHas(other);
        const draft = world.mirror.readDraft({ threadId: mine });
        const part = readIds(world.saved.get(other)?.bytes)[0]!;
        world.showRobot((yield* draft).manifest!.source, part);
        const watch = world.rebuilds.watch({ threadId: mine });
        const draws: Tracer.NativeSpan[] = [];
        let released = false;
        let fallback = false;
        let replaced = false;
        const tracer = Tracer.make({
          span: (options) => {
            if (released && options.name === "CadLocalRebuilds.buildInParts") {
              fallback = true;
              world.retireWorker();
            }
            if (released && options.name === "LocalBuilder.prepare") replaced = true;
            const span = new Tracer.NativeSpan(options);
            if (options.name === "CadLocalRebuilds.drawSize") draws.push(span);
            return span;
          },
        });
        yield* setValues(world, { thk: mode === "independent" ? "22 mm" : "20 mm" });
        yield* watch.pipe(Stream.runDrain, Effect.withTracer(tracer), Effect.forkScoped);
        if (mode === "independent") {
          const earlier = yield* draft;
          yield* world.until(mine, ({ result }) => result?.draftRevision === earlier.revision);
          yield* setValues(world, { thk: "20 mm" });
        }
        const first = yield* draft;
        yield* world.until(mine, ({ result }) => result?.draftRevision === first.revision);
        world.onshapeHasNone();
        world.waitForReference(true);
        yield* world.syncTables(mine, thicker, first.revision);
        world.checked(
          (yield* draft).manifest!.source,
          mode === "unconfirmed" ? null : mode === "shared" ? "new side at the sent size" : "side",
          mode === "stale",
        );
        if (mode === "clean") {
          // Pause the agent after the verdict and before publication. The
          // debounced panel must join it instead of clearing its state.
          const dropping = yield* Deferred.make<void>();
          const panel = yield* Deferred.make<void>();
          world.beforeDrop(
            Effect.andThen(Deferred.succeed(dropping, undefined), Deferred.await(panel)),
          );
          const check = yield* world.rebuild().pipe(Effect.forkScoped);
          yield* Deferred.await(dropping).pipe(Effect.timeout("5 seconds"));
          world.afterShapesRead(Effect.asVoid(Deferred.succeed(panel, undefined)));
          yield* Deferred.await(panel).pipe(Effect.timeout("5 seconds"));
          const result = yield* Fiber.join(check);
          assert.strictEqual(result.draftRevision, (yield* draft).revision);
          assert.strictEqual((yield* world.rebuilds.current({ threadId: mine })).result, result);
          return;
        }
        const drawing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        // A switch while checking a sibling must not let the rejected
        // picture's fallback prepare another worker for the old robot.
        if (mode === "shared")
          world.beforeNeighbours(
            Effect.gen(function* () {
              yield* world.rebuilds.releaseAssembly;
              yield* world.onshapeHas(other).pipe(Effect.orDie);
              world.waitForReference(false);
              released = true;
            }),
          );
        if (mode === "independent")
          world.beforePicture(
            Effect.andThen(Deferred.succeed(drawing, undefined), Deferred.await(finish)),
          );
        yield* setValues(world, { thk: "22 mm" });
        const revision = (yield* draft).revision;
        const agent =
          mode === "independent"
            ? yield* Deferred.await(drawing).pipe(
                Effect.andThen(world.rebuild()),
                Effect.forkScoped,
              )
            : null;
        if (agent) {
          yield* Deferred.await(drawing).pipe(Effect.timeout("10 seconds"));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(finish, undefined);
        }
        const observed = yield* watch.pipe(
          Stream.filter(
            (state) =>
              state.picture?.draftRevision === revision || state.result?.draftRevision === revision,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.withTracer(tracer),
          Effect.timeout("12 seconds"),
        );
        if (mode !== "independent") {
          assert.strictEqual(world.pictures(), 0);
          assert.isUndefined(observed.picture);
          if (mode === "shared") {
            assert.strictEqual((yield* world.rebuild()).draftRevision, revision);
            assert.isTrue(fallback);
            assert.isFalse(replaced);
          }
          return;
        }
        assert.strictEqual(observed.picture?.modelId, "picture 1");
        assert.strictEqual(draws[0]?.attributes.get("repeated"), true);
        const current = world.rebuilds.current({ threadId: mine });
        const settled = yield* watch.pipe(
          Stream.filter(
            (state) => state.result?.draftRevision === revision && state.rebuilding === null,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("5 seconds"),
        );
        assert.strictEqual(settled.picture?.modelId, "picture 1");
        assert.isTrue(settled.result?.referencePending);
        assert.strictEqual((yield* Fiber.join(agent!)).draftRevision, revision);
        // The edited studio arrives after the picture. It must not replace it or publish twice.
        yield* world.onshapeHas(other);
        world.waitForReference(false);
        assert.strictEqual((yield* world.rebuild()).draftRevision, revision);
        assert.strictEqual((yield* current).picture?.modelId, "picture 1");
        yield* world.rebuilds.releaseAssembly;
        assert.strictEqual((yield* current).picture?.modelId, "picture 1");
        assert.strictEqual((yield* current).result?.draftRevision, revision);
        assert.strictEqual(world.pictures(), 1);
        assert.notProperty((yield* current).result, "referencePending");
        // A conflicting exact response must withdraw this drawing and block the next size.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const different = world.saved.get(other)!;
        const folder = path.join(world.stateDir, "userdata", "cad-models");
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* fs.writeFile(
          path.join(folder, different.modelId + ".cadm"),
          Buffer.from(different.bytes, "base64"),
        );
        assert.strictEqual(
          yield* world.rebuilds.comparePreview({
            threadId: mine,
            draftRevision: revision,
            localModelId: settled.picture!.partModelId,
            onshapeModelId: different.modelId,
            made: settled.picture!.partly!.made,
          }),
          "differs",
        );
        assert.isUndefined((yield* current).picture);
        yield* setValues(world, { thk: "23 mm" });
        yield* world.rebuild();
        assert.isUndefined((yield* current).picture);
        yield* setValues(world, { thk: "22 mm" });
        yield* world.rebuild();
        assert.isUndefined((yield* current).picture);
        assert.strictEqual(world.pictures(), 1);
      }),
    ),
);

it.live("a Send can read the current drawing while an agent is waiting for base inputs", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      world.afterShapesRead(
        Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(resume)),
      );
      const agent = yield* world.rebuild().pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      const snapshot = yield* Effect.suspend(() => world.rebuilds.current({ threadId: mine })).pipe(
        Effect.timeoutOption("1 second"),
        Effect.ensuring(Deferred.succeed(resume, undefined)),
      );
      assert.deepEqual(Option.getOrThrow(snapshot), { rebuilding: null, result: null });
      yield* Fiber.join(agent);
    }),
  ),
);

// Wrong evidence can come from a stale file, revision or mapping, two exchanged
// parts, or an unchanged id hiding an edit. A check may not certify another size,
// erase a failed feature, override a mismatch or change the Send gate.
it.live("compares each saved preview part by id and remembers only the checked edit", () =>
  run(
    Effect.gen(function* () {
      const unknown = decodeFeature({
        ...custom("opaque"),
        featureType: "external",
        parameters: [],
      });
      const world = yield* startWorld(
        [
          [mine, [unknown, ...withoutSizes.slice(0, 2)]],
          [other, withoutSizes.slice(0, 2)],
        ],
        {
          robot: true,
          estimate: () => Effect.succeed(null),
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
        },
      );
      yield* world.rebuild(other);
      const resize = Effect.fnUntraced(function* (thk: string) {
        yield* setValues(world, { thk });
        return yield* world.rebuild();
      });
      // A deferred shape read can finish without another change to the draft.
      world.onshapeHasNone();
      const unsupported = yield* resize("20 mm");
      assert.strictEqual(unsupported.stop?.reason, "not-supported");
      assert.notProperty(unsupported, "referencePending");
      world.waitForReference(true);
      const waiting = yield* world.rebuild();
      assert.strictEqual(waiting.stop?.reason, "not-supported");
      assert.strictEqual(waiting.originalStop?.reason, "not-supported");
      assert.isUndefined(waiting.partly);
      assert.propertyVal(waiting, "referencePending", true);
      world.waitForReference(false);
      yield* world.onshapeHas(other);
      const first = yield* world.rebuild();
      assert.strictEqual(first.draftRevision, waiting.draftRevision);
      assert.notProperty(first, "referencePending");
      assert.strictEqual(first.partly?.level, "probable", JSON.stringify(first));
      const { modelId: localModelId, made } = first.partly!;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(world.stateDir, "userdata", "cad-models");
      yield* fs.makeDirectory(folder, { recursive: true });
      const save = Effect.fnUntraced(function* (bytes: Uint8Array) {
        const hash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        yield* fs.writeFile(path.join(folder, hash + ".cadm"), bytes);
        return hash;
      });
      const bytes = Buffer.from(world.saved.get(mine)!.bytes, "base64");
      const from = readShapeFile(bytes);
      const part = { ...from.header.parts[0]!, partId: made[0]!.syncedPartId! };
      const onshapeModelId = yield* save(joinParts([{ from, part }])!);
      const args = {
        threadId: mine,
        draftRevision: first.draftRevision,
        localModelId,
        onshapeModelId,
        made,
      };
      const compare = world.rebuilds.comparePreview;
      assert.isNull(yield* compare({ ...args, made: [] }));
      assert.isNull(yield* compare({ ...args, draftRevision: 0 }));
      assert.isNull(yield* compare({ ...args, onshapeModelId: "a".repeat(64) }));
      assert.strictEqual(yield* save(bytes), localModelId);
      assert.strictEqual(yield* compare(args), "same");
      assert.strictEqual((yield* resize("21 mm")).partly?.level, "probable");
      assert.isNull(yield* compare(args));
      // Pause a comparison after it took the proven picture. A strict
      // result can reassess the very same bodies while the file is read.
      const different = yield* save(Buffer.from(world.saved.get(other)!.bytes, "base64"));
      const watch = world.rebuilds.watch({ threadId: mine });
      yield* watch.pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      yield* setValues(world, { thk: "20 mm" });
      const shown = yield* watch.pipe(
        Stream.filter((state) => state.partPicture?.partly?.level === "proven"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("5 seconds"),
      );
      const draftRevision = shown.partPicture!.draftRevision;
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      world.beforeReads(
        Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(release)),
      );
      const checking = yield* compare({ ...args, draftRevision, onshapeModelId: different }).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(reading).pipe(Effect.timeout("5 seconds"));
      world.beforeReads(Effect.void);
      const repeat = (yield* world.until(
        mine,
        (state) => state.result?.draftRevision === draftRevision,
      )).result!;
      assert.strictEqual(repeat.partly?.level, "proven");
      assert.strictEqual(repeat.partly?.features[0]?.status, "NOT_BUILT");
      assert.isNull(repeat.modelId);
      assert.deepEqual(yield* (yield* sendNow(world)).before(), {
        _tag: "not-compared",
        reason: "not-built-here",
      });
      // The panel has seen this picture but is already in the next rebuild
      // when the comparison rejects it. It cannot be offered a second time.
      const state = yield* SubscriptionRef.make<CadLocalRebuild>({
        rebuilding: null,
        result: repeat,
      });
      const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
      yield* world.rebuilds
        .withEstimates({ threadId: mine }, SubscriptionRef.changes(state), () =>
          Effect.die("no estimate"),
        )
        .pipe(
          Stream.runForEach((s) => SubscriptionRef.set(seen, s)),
          Effect.forkScoped({ startImmediately: true }),
        );
      const delivered = (revision: number) =>
        SubscriptionRef.changes(seen).pipe(
          Stream.filter((s) => s?.result?.draftRevision === revision && s.rebuilding === null),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.timeout("5 seconds"),
        );
      yield* delivered(draftRevision);
      yield* SubscriptionRef.set(state, { rebuilding: draftRevision + 1, result: repeat });
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(yield* Fiber.join(checking), "differs");
      // A live mismatch strips the picture. The next rebuild is also blocked.
      for (const stopped of [yield* world.rebuild(), yield* resize("22 mm")]) {
        assert.isUndefined(stopped.partly);
        assert.strictEqual(stopped.stop?.reason, "not-supported");
        assert.strictEqual(stopped.originalStop?.reason, "not-supported");
        assert.notProperty(stopped, "referencePending");
      }
      const blocked = yield* resize("20 mm");
      assert.isUndefined(blocked.partly);
      yield* SubscriptionRef.set(state, { rebuilding: null, result: blocked });
      assert.isUndefined((yield* delivered(blocked.draftRevision))?.retained);
    }),
  ),
);

it.live("S1 reuses a complete preview and still compares the actual branch file", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const builds = path.join(world.stateDir, "userdata", "cad", "local-builds");
      yield* world.rebuild();
      const original = world.saved.get(mine)!.bytes;
      yield* world.edit(mine, [thickness("20 mm")]);
      // Hold the live preview after writing its file until Send asks for the shapes.
      const saved = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      world.afterSave(Effect.andThen(Deferred.succeed(saved, undefined), Deferred.await(reading)));
      const building = yield* Effect.forkScoped(world.rebuild());
      yield* Deferred.await(saved);
      const preview = world.saved.get(mine)!;
      const { answer, file, compare } = yield* sendNow(world);
      // Store the preview where CadModels publishes it, separate from Onshape's reply.
      const local = path.join(path.dirname(file), preview.modelId + ".cadm");
      yield* answer;
      yield* fs.copyFile(file, local);
      world.afterShapesRead(Effect.asVoid(Deferred.succeed(reading, undefined)));
      assert.deepEqual(yield* compare(), { _tag: "same" });
      assert.strictEqual((yield* Fiber.join(building)).modelId, preview.modelId);
      yield* fs.writeFile(file, Buffer.from(original, "base64"));
      assert.strictEqual((yield* compare())._tag, "differs");
      const builtAgain = () =>
        fs
          .readDirectory(builds)
          .pipe(Effect.map((files) => files.some((f) => f.endsWith(".sent"))));
      assert.isFalse(yield* builtAgain(), "no second draft was built for the comparison");

      // Even a valid file is unusable if its contents no longer match its id.
      yield* fs.copyFile(file, local);
      assert.strictEqual((yield* compare())._tag, "differs");
      assert.isTrue(yield* builtAgain(), "rebuild when the stored preview cannot be trusted");
    }),
  ),
);

it.live("S1 S3 what was sent is compared, whatever became of the draft since", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      yield* world.edit(mine, [thickness("20 mm")]);
      yield* world.rebuild();
      const { answer, compare } = yield* sendNow(world);
      yield* answer;
      yield* world.edit(mine, [thickness("25 mm")]);
      const now = yield* world.rebuild();
      const preview = world.saved.get(mine)!;
      assert.deepEqual(yield* compare(), { _tag: "same" });
      // And as if Onshape had made it 5 mm thicker than what was sent.
      yield* answer;
      const check = yield* compare();
      if (check._tag !== "differs") return assert.fail(JSON.stringify(check));
      assert.deepEqual(check.parts, { here: 1, onshape: 1 });
      const [place] = check.places;
      // The rounding at the foot of the boss went up with it.
      assert.closeTo(place!.max[2] - place!.min[2], 0.006, 1e-3);
      assert.strictEqual(place!.material, "more");
      // Neither the preview nor the draft noticed.
      assert.strictEqual(world.saved.get(mine), preview);
      assert.deepEqual(yield* world.rebuild(), now);
      assert.strictEqual(world.onshapeCalls(), 0);
    }),
  ),
);

// The user can switch after seeing a trusted preview. Losing the selected model slot
// must not hide a different shape in the checked version of the original part.
it.live.each([false, true])(
  "document Send: compares a hidden part with its own trusted base (custom %s)",
  (customCode) =>
    run(
      Effect.gen(function* () {
        let reads = 0;
        const world = yield* startWorld(
          [
            [mine, customCode ? [...bracket, heel] : bracket],
            [other, plate],
          ],
          customCode
            ? {
                puppet: true,
                loadFeatureStudios: true,
                bridge: {
                  session: Stream.succeed(signedIn),
                  call: () =>
                    Effect.sync(() => {
                      reads++;
                      return studio;
                    }),
                },
              }
            : {},
        );
        if (customCode) {
          const seen = yield* world.watchForFile(".module");
          yield* world.onshapeHasText("");
          yield* world.rebuilds.watch({ threadId: mine }).pipe(Stream.runDrain, Effect.forkScoped);
          yield* seen;
        }
        yield* world.edit(mine, [thickness("20 mm")]);
        yield* world.rebuild();
        const { answer, compare } = yield* sendNow(world, customCode ? exampleBodies() : undefined);
        yield* world.edit(mine, [thickness("25 mm")]);
        yield* world.rebuild();
        yield* answer;
        const { revision } = yield* world.mirror.readDraft({ threadId: mine });
        const { manifest } = yield* world.mirror.readDraft({ threadId: other });
        const { documentId, workspaceId, elementId } = manifest!.source;
        yield* world.mirror.importPartStudio(
          {
            threadId: mine,
            url: `https://cad.onshape.com/documents/${documentId}/w/${workspaceId}/e/${elementId}`,
          },
          { revision, picked: true, during: (replace) => replace },
        );
        yield* world.rebuild();
        world.onshapeIsOfAnother(true);
        assert.strictEqual((yield* compare())._tag, customCode ? "same" : "differs");
        assert.strictEqual(reads, customCode ? 1 : 0);
      }),
    ),
);

it.live("S2 nothing is called the same that was not compared", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, bracket],
        [other, plate],
      ]);
      const why = (
        reason: Extract<CadShapeCheck, { readonly _tag: "not-compared" }>["reason"],
      ): CadShapeCheck => ({ _tag: "not-compared", reason });
      yield* world.edit(mine, [thickness("20 mm")]);
      yield* world.rebuild();
      const { answer, compare, before, file } = yield* sendNow(world);
      const fs = yield* FileSystem.FileSystem;
      assert.isNull(yield* before(), "only the shape can tell");
      assert.deepEqual(yield* compare(), why("not-built-here"), "there is no file");
      yield* answer;
      assert.deepEqual(yield* compare(), { _tag: "same" });
      const ids = readIds(world.saved.get(mine)!.bytes);
      assert.deepEqual(yield* compare([...ids, "imported"]), why("no-shape"));
      assert.deepEqual(yield* compare([]), why("no-shape"));
      const bytes = yield* fs.readFile(file);
      yield* fs.writeFile(file, bytes.subarray(0, bytes.length >> 1));
      assert.deepEqual(yield* compare(), why("not-built-here"), "the file is cut off");
      yield* answer;
      assert.deepEqual(yield* compare(), { _tag: "same" });

      // A feature that this computer cannot build.
      yield* world.edit(mine, [addLast(custom("stop"), bracket.at(-1)!.featureId)]);
      const stopped = yield* sendNow(world);
      assert.deepEqual(yield* stopped.compare(), why("not-built-here"));

      // The unedited part is not built as Onshape has it.
      yield* world.rebuild(other);
      yield* world.onshapeHas(other);
      assert.isNull(yield* before(), "nobody has built it yet, and this builds nothing");
      yield* world.rebuild();
      assert.deepEqual(yield* before(), why("not-built-here"), "whatever the shape is");
      assert.deepEqual(yield* compare(), why("not-built-here"));
    }),
  ),
);

it.live("S3 a draft that was sent is not compared once another part took its place", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([
        [mine, plate],
        [other, bracket],
      ]);
      yield* world.rebuild();
      const { answer, compare, before } = yield* sendNow(world);
      yield* answer;
      assert.deepEqual(yield* compare(), { _tag: "same" });
      yield* world.importInto(mine, 1);
      assert.isNull(yield* before(), "the other part can go again");
      assert.deepEqual(yield* compare(), { _tag: "not-compared", reason: "copy-changed" });
    }),
  ),
);

it.live("S2 a newer main can have other values in the Variable Studios", () =>
  run(
    Effect.gen(function* () {
      const table = {
        variableStudioReference: { referenceElementId: "b".repeat(24) },
        variables: [],
      };
      for (const [variableTables, isCompared] of [
        [[], true],
        [[table], false],
      ] as const) {
        const world = yield* startWorld([[mine, plate]], { variableTables });
        yield* world.rebuild();
        const { answer, compare } = yield* sendNow(world);
        yield* answer;
        assert.deepEqual(yield* compare(), { _tag: "same" });
        assert.strictEqual((yield* compare(undefined, true))._tag === "same", isCompared);
      }
    }),
  ),
);

it.live("S9 a comparison that never ends is ended, and the preview goes on", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, plate]], { puppet: true });
      yield* world.edit(mine, [addLast(custom("stuck"), plate.at(-1)!.featureId)]);
      const fs = yield* FileSystem.FileSystem;
      const { compare, file } = yield* sendNow(world);
      // Only its header is read here, and the puppet reads nothing.
      const header = JSON.stringify({ ...EMPTY_HEADER, parts: [PART] });
      const start = Buffer.alloc(8);
      start.writeUInt32LE(header.length, 4);
      yield* fs.writeFile(file, Buffer.concat([start, Buffer.from(header)]));
      assert.deepEqual(yield* compare([PART.partId]), {
        _tag: "not-compared",
        reason: "out-of-time",
      });
      yield* world.edit(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make("stuck") },
      ]);
      assert.isNull((yield* world.rebuild()).stop);
    }),
  ),
);

const NOWHERE = { min: [0, 0, 0], max: [0, 0, 0] };
const NO_BYTES = { byteOffset: 0, length: 0 };
const EMPTY_HEADER = {
  formatVersion: 1,
  bounds: NOWHERE,
  meshes: [],
  sections: {
    positions: NO_BYTES,
    normals: NO_BYTES,
    indices: NO_BYTES,
    faceEnds: NO_BYTES,
    edgePoints: NO_BYTES,
    edgeEnds: NO_BYTES,
  },
};
const PART = {
  partId: "JHD",
  name: "Plate",
  mesh: 0,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  color: [255, 255, 255, 255],
  faceColors: [],
  faceIds: [],
  edgeIds: [],
  faceFeatureIds: [],
};

// A complete import may stand in for missing body answers while details arrive.
// A mixed or unlabelled face would make the subtraction unsafe.
it("applies a mirror to the new estimate, preserving the fixed import and comparing the resulting bodies", () => {
  const sample = estimateContext(1.25);
  const input = {
    ...sample,
    features: [
      ...sample.features,
      decodeFeature({ featureId: "fixed", featureType: "importDerived", name: "Imported" }),
    ],
    edits: reverseSolids,
  };
  const imported = OnshapeFeatureId.make("fixed");
  const base = (mixed: boolean) =>
    withPartDetails(estimateModel(), (p) => ({
      ...p,
      isSolid: true,
      faceFeatureIds: p.faceIds.map(() =>
        p.partId === "fixed"
          ? mixed
            ? [imported, reflect.featureId]
            : [imported]
          : [OnshapeFeatureId.make("cap")],
      ),
    }));
  const result = fullEstimate(base(false), 1, 1.25, input)!;
  const { header } = readShapeFile(result.file);
  assert.deepEqual(
    header.parts.map((p) => p.partId),
    ["fixed", "local:copy:0", "local:copy:1", "local:copy:2"],
  );
  assert.closeTo(header.bounds.max[2], 1.35, 1e-6);
  assert.closeTo(header.bounds.min[0], -0.1, 1e-6);
  assert.isTrue(compareEstimate(result.boxes, result.file, header.parts.slice(1)).matches);
  const fallback = fullEstimate(base(true), 1, 1.25, input)!;
  assert.deepEqual(fallback.omitted, ["copy", "remove"]);
  assert.closeTo(readShapeFile(fallback.file).header.bounds.max[2], 1.35, 1e-6);
});

// An engine-only insertion must not swallow later body operations. The estimate
// can omit the insertion, but it must report exactly what the file contains.
it.live("shows the height and mirror across subsets and orders of mixed edits", () =>
  run(
    Effect.gen(function* () {
      const sample = estimateContext(1.25);
      const base = [
        ...sample.features,
        decodeFeature({ featureId: "fixed", featureType: "importDerived", name: "Imported" }),
      ];
      const world = yield* startWorld([[mine, base]]);
      const original = yield* world.mirror.readDraft({ threadId: mine });
      const file = withPartDetails(estimateModel(), (p) => ({ ...p, isSolid: true }), {
        solids: ["fixed", "bar", "post", "cap"],
        createdBy: { fixed: ["fixed"] },
      });
      const change = { elementId: SIZES, name: "height", expression: "1250 mm" };
      const formula = { elementId: SIZES, name: "count", expression: "floor(#height / (100 mm))" };
      const pattern = (id: string, type: string) =>
        decodeFeature({
          featureId: id,
          featureType: "linearPattern",
          name: id,
          btType: "BTMFeature-134",
          parameters: [
            {
              parameterId: "patternType",
              btType: "BTMParameterEnum-145",
              value: type,
              enumName: "PatternType",
            },
          ],
        });
      const cut = [
        decodeFeature({ featureId: "outline", name: "Outline", featureType: "newSketch" }),
        decodeFeature({
          featureId: "cut",
          name: "Cut",
          featureType: "extrude",
          parameters: [{ parameterId: "operationType", value: "REMOVE" }],
        }),
        pattern("holes", "FEATURE"),
      ];
      const rows = [pattern("rowA", "PART"), pattern("rowB", "PART")];
      const groups = [cut, rows, reverseSolids];
      function* orders(left: OnshapeFeature[][]): Generator<OnshapeFeature[]> {
        yield [];
        for (const group of left)
          for (const tail of orders(left.filter((g) => g !== group))) yield [...group, ...tail];
      }
      for (const added of orders(groups))
        for (const edited of [false, true])
          for (const extra of [false, true]) {
            const workingFeatures = [...base, ...added];
            if (edited) workingFeatures[0] = { ...base[0]!, name: "Edited plane" };
            const draft = {
              ...original,
              manifest: { ...original.manifest!, isRolledToEnd: true as const },
              workingFeatures,
              operations: diffFeatures(base, workingFeatures),
              variableChanges: extra ? [formula, change] : [change],
            };
            const split = added.findIndex((f) => !cut.includes(f));
            assert.deepEqual(bodyEdits(draft) ?? [], split < 0 ? [] : added.slice(split));
            const edits = bodyEdits(draft, "estimate") ?? [];
            const result = fullEstimate(file, 1, 1.25, {
              ...sample,
              features: base,
              ...(edits.length && { edits }),
            })!;
            const { header } = readShapeFile(result.file);
            const mirrored = added.includes(reverseSolids[0]!);
            assert.closeTo(header.bounds.max[2], 1.35, 1e-6);
            assert.closeTo(header.bounds.min[0], mirrored ? -0.1 : 0, 1e-6);
            const coverage = drawingCoverage(draft, undefined, undefined, undefined, {
              change,
              edits: edits.filter((f) => !result.omitted?.includes(f.featureId)),
            }).coverage!;
            assert.deepEqual(
              coverage.features.filter((f) => !f.drawn).map((f) => f.name),
              [
                ...(edited ? ["Edited plane"] : []),
                ...added.filter((f) => !reverseSolids.includes(f)).map((f) => f.name),
              ],
            );
            assert.deepEqual(
              coverage.sizes.map((s) => s.drawn),
              extra ? [false, true] : [true],
            );
          }
    }),
  ),
);

// Once a mismatch is known, closing the comparing panel must not leave
// another subscriber offering a drawing the service has already blocked.
it.live("clears the same drawing in both chats when the panel closes during rejection", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const world = yield* startWorld([[mine, bodySources]], { atEnd: true }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) =>
            to.endsWith("preview-checks.json")
              ? Deferred.succeed(writing, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(fs.rename(from, to)),
                )
              : fs.rename(from, to),
        }),
      );
      yield* world.importInto(other, 0);
      const path = yield* world.onshapeHasText("");
      const file = exampleBodies({ tool: ["one", "wire"], spent: [] });
      yield* fs.writeFile(path, file);
      const [look] = looksIn(
        readShapeFile(file).header,
        bodySources.map((f) => f.featureId),
      );
      const { revision } = yield* world.mirror.readDraft({ threadId: other });
      yield* world.mirror.updateDraft(
        { threadId: other, revision, operations: [], partLooks: [{ ...look!, name: "Outer" }] },
        "user",
      );
      const edit = addLast(reflect, OnshapeFeatureId.make("spent"));
      for (const threadId of [mine, other]) {
        yield* world.edit(threadId, [edit]);
        yield* world.rebuild(threadId);
      }
      const current = (threadId: ThreadId) => world.rebuilds.current({ threadId });
      const result = (yield* current(mine)).result!;
      const { modelId, made } = result.partly!;
      const sibling = (yield* current(other)).result!.partly!;
      assert.isTrue((yield* current(other)).result?.coverage?.looks?.[0]?.drawn);
      assert.notStrictEqual(sibling.modelId, modelId);
      const exact = exampleBodies();
      const exactId = NodeCrypto.createHash("sha256").update(exact).digest("hex");
      const folder = (yield* Path.Path).join(world.stateDir, "userdata", "cad-models");
      yield* fs.writeFile(folder + "/" + exactId + ".cadm", exact);
      const comparing = yield* world.rebuilds
        .comparePreview({
          threadId: mine,
          draftRevision: result.draftRevision,
          localModelId: modelId,
          onshapeModelId: exactId,
          made,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(writing).pipe(
        Effect.timeout("5 seconds"),
        Effect.tap(() => Effect.sync(() => comparing.interruptUnsafe())),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(comparing)));
      assert.isTrue(world.rebuilds.isBlocked(sibling));
      for (const threadId of [other, mine]) {
        const state = yield* current(threadId);
        assert.isUndefined(state.result?.partly);
        assert.isUndefined(state.result?.coverage);
      }
    }),
  ),
);

// The first file drew width. The second draws thickness but loses width.
// Closing a panel, reopening it without those pixels, and a checked preview
// must not let an old retention override what the panel chose most recently.
it.live.each(["reopen", "checked", "two panels", "early check", "early reopen", "early pending"])(
  "uses the panel's last drawing decision after %s",
  (end) =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld([[mine, withoutSizes.slice(0, 2)]], {
          puppet: true,
          robot: true,
          variableTables: [studioTable(width, ["thk", "12 mm", "0.012 meter"]), ownTable()],
          estimate: () => Effect.succeed(null),
        });
        const fs = yield* FileSystem.FileSystem;
        world.saved.set(other, { modelId: "synced", revision: 1, bytes: "" });
        yield* world.onshapeHasText("");
        const input = { threadId: mine };
        world.showStudio((yield* world.mirror.readDraft(input)).manifest!.source);
        const picture = () => world.rebuilds.current(input, "picture");
        const build = Effect.fnUntraced(function* (modelId: string, value?: string) {
          const drawnVariables = [(value ? "thk" : "width") + "_" + SIZES];
          yield* fs.writeFileString(
            world.worker + ".partial",
            JSON.stringify({ modelId, drawnVariables }),
          );
          yield* setValues(world, { width: "90 mm", ...(value && { thk: value }) });
          const result = yield* world.rebuilds.rebuild(input);
          assert.strictEqual(result.partly?.modelId, modelId);
          return result;
        });
        const first = yield* build("wide");
        const state = yield* SubscriptionRef.make<CadLocalRebuild>({
          rebuilding: null,
          result: first,
        });
        const panel = world.rebuilds.withEstimates(input, SubscriptionRef.changes(state), () =>
          Effect.die("no estimate"),
        );
        const seen = yield* SubscriptionRef.make<CadLocalRebuild | null>(null);
        const until = (accept: (s: CadLocalRebuild) => boolean) =>
          SubscriptionRef.changes(seen).pipe(
            Stream.filter((s) => !!s && accept(s)),
            Stream.runHead,
            Effect.timeout("5 seconds"),
          );
        const open = () =>
          panel.pipe(
            Stream.runForEach((s) => SubscriptionRef.set(seen, s)),
            Effect.forkScoped,
          );
        const original = yield* open();
        yield* until((s) => s.result === first);
        const second = yield* build("thick", "22 mm");
        assert.strictEqual((yield* picture()).retained?.modelId, "wide");
        yield* SubscriptionRef.set(state, { rebuilding: null, result: second });
        yield* until((s) => s.retained?.modelId === "wide");
        assert.strictEqual((yield* picture()).retained?.modelId, "wide");
        assert.isUndefined((yield* world.rebuilds.current(input)).retained);
        const checked = (draftRevision: number) => ({
          _tag: "failed" as const,
          draftRevision,
          problems: [],
          partial: {
            _tag: "partial" as const,
            draftRevision,
            modelId: "checked",
            featureIds: {},
            batchId: CadBatchId.make("checked"),
            omitted: 1,
          },
        });
        if (end.startsWith("early")) {
          // The next preview can replace the retained picture while the
          // stream still carries the preceding worker result.
          const saving = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          world.beforeSave(
            Effect.andThen(Deferred.succeed(saving, undefined), Deferred.await(resume)),
          );
          const next = yield* build("thicker", "23 mm").pipe(Effect.forkScoped);
          yield* Deferred.await(saving).pipe(Effect.timeout("5 seconds"));
          const busy = yield* world.rebuilds.current(input);
          assert.strictEqual(busy.result, second);
          assert.strictEqual(busy.rebuilding, second.draftRevision + 1);
          if (end === "early reopen") yield* Fiber.interrupt(original);
          yield* SubscriptionRef.set(state, {
            ...busy,
            ...(end !== "early pending" && { preview: checked(busy.rebuilding!) }),
          });
          const viewer = end === "early reopen" ? yield* open() : original;
          yield* until((s) => s.rebuilding === busy.rebuilding);
          yield* Fiber.interrupt(viewer);
          yield* Deferred.succeed(resume, undefined);
          const third = yield* Fiber.join(next);
          assert.strictEqual((yield* picture()).result, third);
          assert.strictEqual(
            (yield* picture()).retained?.modelId,
            end === "early pending" ? "wide" : undefined,
          );
          return;
        }
        if (end === "checked") {
          yield* SubscriptionRef.set(state, {
            rebuilding: null,
            result: second,
            preview: checked(second.draftRevision),
          });
          yield* until((s) => !!s.preview);
          assert.isUndefined((yield* picture()).retained);
          yield* Fiber.interrupt(original);
        } else {
          if (end === "reopen") yield* Fiber.interrupt(original);
          const fresh = yield* open();
          yield* until((s) => s.result === second && !s.retained);
          if (end === "two panels") {
            assert.strictEqual((yield* picture()).retained?.modelId, "wide");
            yield* Fiber.interrupt(original);
          }
          assert.isUndefined((yield* picture()).retained);
          yield* Fiber.interrupt(fresh);
        }
        const third = yield* build("thicker", "23 mm");
        assert.strictEqual((yield* picture()).result, third);
        assert.isUndefined((yield* picture()).retained);
      }),
    ),
);

// Exercise the real copy lock and subscription. A committed edit must start without
// reopening the draft, even when the ordinary status read cannot finish yet.
it.live.each(["second save", "undo", "another tab holding the lock"] as const)(
  "committed feature edits start before a status reread with %s",
  (next) =>
    run(
      Effect.gen(function* () {
        const world = yield* startWorld();
        // The test double that synthesizes a synced model itself opens the draft.
        yield* world.rebuild();
        yield* world.onshapeHas(mine);
        const input = { threadId: mine };
        const mark = yield* world.keep("Before");
        const original = yield* world.mirror.readDraft(input);
        const first = original.revision + 1;
        const last = next === "another tab holding the lock" ? first : first + 1;
        const ready = yield* Deferred.make<void>();
        const began = yield* Deferred.make<void>();
        const shown = yield* Deferred.make<void>();
        const reads = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const published = new Set<number>();
        yield* world.rebuilds.watch(input).pipe(
          Stream.runForEach(({ rebuilding, result }) =>
            Effect.gen(function* () {
              if (rebuilding === first) yield* Deferred.succeed(began, undefined);
              if (!result) return;
              if (result.draftRevision === original.revision)
                yield* Deferred.succeed(ready, undefined);
              else published.add(result.draftRevision);
              if (result.draftRevision === last) yield* Deferred.succeed(shown, undefined);
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"));
        world.beforeReads(Deferred.await(reads));
        const holding = yield* Deferred.make<void>();
        const saved = yield* Deferred.make<void>();
        world.beforeSave(
          Effect.andThen(Deferred.succeed(saved, undefined), Deferred.await(released)),
        );
        const change = world.mirror.updateDraft(
          { ...input, revision: original.revision, operations: [thickness("20 mm")] },
          "agent",
        );
        yield* Effect.gen(function* () {
          if (next === "another tab holding the lock") {
            const holder = yield* world.mirror
              .whileRestorable(
                { ...input, milestoneId: mark.milestoneId },
                Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(released)),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(holding).pipe(Effect.timeout("3 seconds"));
            const waiting = yield* change.pipe(Effect.forkScoped({ startImmediately: true }));
            assert.isFalse(yield* Deferred.isDone(began));
            yield* Deferred.succeed(released, undefined);
            yield* Fiber.join(holder);
            yield* Fiber.join(waiting);
          } else yield* change;
          yield* Deferred.await(began).pipe(Effect.timeout("3 seconds"));
          const state = yield* world.rebuilds.current(input);
          assert.isUndefined(state.immediateSize);
          assert.strictEqual(state.immediateFeature, first);
          yield* Deferred.succeed(reads, undefined);
          if (next === "another tab holding the lock") return;
          yield* Deferred.await(saved).pipe(Effect.timeout("10 seconds"));
          world.beforeSave(Effect.void);
          const operations =
            next === "undo"
              ? diffFeatures(
                  (yield* world.mirror.readDraft(input)).workingFeatures,
                  original.workingFeatures,
                )
              : [thickness("24 mm")];
          yield* world.mirror.updateDraft({ ...input, revision: first, operations }, "user");
          yield* world.until(
            mine,
            (state) => state.rebuilding === last || state.result?.draftRevision === last,
          );
        }).pipe(
          Effect.ensuring(
            Effect.all([Deferred.succeed(reads, undefined), Deferred.succeed(released, undefined)]),
          ),
        );
        yield* Deferred.await(shown).pipe(Effect.timeout("10 seconds"));
        assert.deepEqual([...published], [last]);
        assert.strictEqual((yield* world.mirror.readDraft(input)).revision, last);
      }),
    ),
);

it.live("validates a saved drawing without reopening its draft after the history check", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld();
      yield* world.rebuild();
      yield* world.onshapeHas(mine);
      yield* world.edit(mine, [thickness("20 mm")]);
      let rereads = 0;
      world.afterSave(
        Effect.sync(() => {
          world.beforeReads(
            Effect.sync(() => {
              rereads++;
            }),
          );
        }),
      );
      const result = yield* world.rebuild();
      assert.isNotNull(result.modelId);
      assert.strictEqual(world.saved.get(mine)?.modelId, result.modelId);
      assert.strictEqual(rereads, 0);
    }),
  ),
);

it.live("keeps the feature Undo delay when a partial drawing comes from the cache", () =>
  run(
    Effect.gen(function* () {
      const world = yield* startWorld([[mine, bodySources]], { atEnd: true });
      const fs = yield* FileSystem.FileSystem;
      const file = yield* world.onshapeHasText("", "one");
      yield* fs.writeFile(file, exampleBodies({ tool: ["one"], spent: [] }));
      const input = { threadId: mine };
      const erase = addLast(removeBodies(madeBy("tool")), reflect.featureId);
      yield* world.edit(mine, [addLast(reflect, OnshapeFeatureId.make("spent"))]);
      yield* world.rebuild();
      yield* world.edit(mine, [erase]);
      const deleted = yield* world.rebuild();
      yield* world.edit(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make("remove") },
      ]);
      yield* world.rebuild();
      yield* world.rebuilds
        .watch(input)
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      const { revision } = yield* world.mirror.updateDraft(
        {
          ...input,
          revision: (yield* world.mirror.readDraft(input)).revision,
          operations: [erase],
        },
        "user",
      );
      const { result } = yield* world.until(mine, (s) => s.result?.draftRevision === revision);
      assert.isDefined(deleted.partly);
      assert.strictEqual(result?.partly?.modelId, deleted.partly?.modelId);
      const current = yield* world.rebuilds.current(input);
      assert.isUndefined(current.result?.partly);
      assert.strictEqual(current.immediateFeature, revision);
    }),
  ),
);

it.live("keeps the feature Undo delay when status starts the same revision first", () =>
  run(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const consumed = yield* Deferred.make<void>();
      const world = yield* startWorld(undefined, { commitGate: { release, consumed } });
      const input = { threadId: mine };
      yield* world.rebuilds.watch(input).pipe(Stream.runDrain, Effect.forkScoped);
      yield* world.until(mine, (s) => !!s.result);
      yield* world.edit(mine, [thickness("20 mm")]);
      const { revision } = yield* world.mirror.readDraft(input);
      yield* world.until(
        mine,
        (s) => s.rebuilding === revision || s.result?.draftRevision === revision,
      );
      assert.isUndefined((yield* world.rebuilds.current(input)).immediateFeature);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(consumed).pipe(Effect.timeout("2 seconds"));
      assert.strictEqual((yield* world.rebuilds.current(input)).immediateFeature, revision);
    }),
  ),
);
