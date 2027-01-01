import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CadBatchId,
  type CadDraft,
  type CadModelBase,
  type CadPartLook,
  CadRequestError,
  CadTargetNotEmptyError,
  type OnshapeCall,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeElementId,
  OnshapeMicroversionId,
  type OnshapeResponse,
  OnshapeBlockedError,
  type OnshapeError,
  OnshapeSignedOutError,
  OnshapeTooLargeError,
  OnshapeUnavailableError,
  OnshapeUserId,
  ThreadId,
  MessageId,
  type CadMilestoneId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { asInDraft } from "../assembly/draftBodies.ts";
import { planSteps } from "../batch/featureDiff.ts";
import * as CadModels from "../models/CadModels.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadMirror from "./CadMirror.ts";
import * as CadRequests from "./CadRequests.ts";
import * as LocalCopies from "./LocalCopies.ts";
import * as Milestones from "./Milestones.ts";
import recordedFeatures from "./fixtures/features.json" with { type: "json" };

// Written from a list of ways to fail, grouped as the tests are: a copy that mixes two states of
// main, edits dropped without consent, two editors overwriting each other unseen, direct edits that
// are missed or break the draft, operations that do not add up to the working list, and a crash or
// full disk at any single step.

const DOCUMENT = "d".repeat(24);
const WORKSPACE = "a".repeat(24);
const ELEMENT = "e".repeat(24);
const OTHER_TAB = "f".repeat(24);
const TABLE = OnshapeElementId.make("b".repeat(24));
const URL = `https://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${ELEMENT}`;
const ACCOUNT = OnshapeUserId.make("c".repeat(24));
const threadId = ThreadId.make("mcp:launch:thread/1");
const version = (n: number) => OnshapeMicroversionId.make(n.toString(16).padStart(24, "0"));
const id = (value: string) => OnshapeFeatureId.make(value);

const base = Schema.decodeSync(Schema.Array(OnshapeFeature))(recordedFeatures.features);
const [variable, sketch, extrude, fillet] = base as [
  OnshapeFeature,
  OnshapeFeature,
  OnshapeFeature,
  OnshapeFeature,
];
const renamed = (feature: OnshapeFeature, name: string): OnshapeFeature => ({ ...feature, name });
const added = (featureId: string): OnshapeFeature => ({
  btType: "BTMFeature-134",
  featureId: id(featureId),
  featureType: "fillet",
  name: featureId,
  parameters: [],
});

/** Its first parameter twice, as when an edit is written below the old value. */
const twice = (feature: OnshapeFeature): OnshapeFeature => {
  const parameters = feature.parameters as ReadonlyArray<Schema.Json>;
  return { ...feature, parameters: [...parameters, parameters[0]!] };
};

const withoutIds = <A>(value: A): A =>
  JSON.parse(JSON.stringify(value, (key, item) => (key === "deterministicIds" ? [] : item)));
/** A feature that picks an edge by id alone, as the app does when someone clicks one. */
const picking = (featureId: string, edge: string): OnshapeFeature => ({
  ...added(featureId),
  parameters: [
    {
      parameterId: "entities",
      queries: [{ nodeId: `node ${featureId}`, queryString: "", deterministicIds: [edge] }],
    },
  ],
});

const row = (name: string, expression: string, value = "0.01 meter") => ({
  name,
  type: "LENGTH",
  expression,
  value,
  description: "",
});
type Row = ReturnType<typeof row>;
const SIZES = [row("width", "40 mm "), row("height", "20 mm"), row("half", "#width / 2")];
const change = (name: string, expression: string) => ({ elementId: TABLE, name, expression });

const otherTab = (index: number) => `${index + 1}`.repeat(24);

/** In Onshape's own words. */
const NO_SUCH_LEVEL = "Could not find requested precomputed level of detail.";
const detailOf = ({ query }: OnshapeCall) =>
  query?.["precomputedLevelOfDetail"] ?? `${query?.["angleTolerance"]} rad`;

/** Onshape's main workspace, as the bridge would answer for it. */
const makeOnshape = () => {
  const onshape = {
    microversion: version(1),
    /** What each microversion held, so a pinned read never follows main. */
    history: new Map<string, ReadonlyArray<OnshapeFeature>>([[version(1), base]]),
    elementType: "PARTSTUDIO",
    tabVersion: undefined as string | undefined,
    versionsAt: new Map<string, string>(),
    signedIn: true,
    calls: [] as OnshapeCall[],
    /** Runs before a call whose path ends this way is answered. */
    before: (_path: string): Effect.Effect<void> => Effect.void,
    /** Runs once the answer is fixed, before the caller has it. */
    after: (_path: string): void => {},
    status: (_path: string): number => 200,
    /** Faces and edges arrive as answers without content. */
    emptyShapes: false,
    /** Levels of detail it does not have ready, as `detailOf` names them. */
    lacks: new Set<string>(),
    /** Levels of detail it answers with 400, as for an empty Part Studio. */
    refuses: new Set<string>(),
    /** Whether its parts list has any. */
    hasParts: true,
    /** What Onshape answers in. */
    apiVersion: "v17",
    /** Feature lists arrive with the ids of every pick missing, as they sometimes do. */
    losesIds: false,
    fails: (_call: OnshapeCall): OnshapeError | null => null,
    /** The rows of a Variable Studio that the part uses, when there is one. */
    table: null as ReadonlyArray<Row> | null,
    /** How the part refers to it, and what else its own tab answers. */
    reference: {} as Record<string, unknown>,
    inserted: null as ReadonlyArray<string> | null,
    nested: false,
    /** What the part lists of it, when that is not the same rows. */
    listed: null as ReadonlyArray<unknown> | null,
    /** The part uses another one as well, with the same rows. */
    hasSecondTable: false,
    /** More tabs after the usual ones. `uses` is the table, or the place of another one in this list. */
    others: [] as ReadonlyArray<{
      readonly name: string;
      readonly type: string;
      readonly uses: "table" | number | null;
    }>,
    /** The rollback bar stands after the first feature. */
    isRolledBack: false,
    /** Which faces the FeatureScript call says each feature made. */
    faces: {} as Record<string, ReadonlyArray<string>>,
    edit(next: ReadonlyArray<OnshapeFeature>) {
      onshape.microversion = version(onshape.history.size + 1);
      onshape.history.set(onshape.microversion, next);
    },
    /** Someone changes only the Variable Studio. */
    editTable(rows: ReadonlyArray<Row>) {
      onshape.edit(onshape.history.get(onshape.microversion)!);
      onshape.table = rows;
    },
  };
  const answer = (path: string): unknown => {
    const pinned = /\/m\/([0-9a-f]{24})\//.exec(path)?.[1];
    const features = onshape.history.get(pinned ?? onshape.microversion);
    if (path.endsWith("/currentmicroversion")) return { microversion: onshape.microversion };
    if (path.endsWith("/features")) {
      const list = {
        ...recordedFeatures,
        features,
        ...(onshape.isRolledBack && { rollbackIndex: 1 }),
      };
      return onshape.losesIds ? withoutIds(list) : list;
    }
    const ownRows = { variableStudioReference: null, variables: onshape.table };
    if (onshape.hasSecondTable && path.endsWith(`/e/${OTHER_TAB}/variables`)) return [ownRows];
    const other = onshape.others.find((_, index) =>
      path.endsWith(`/e/${otherTab(index)}/variables`),
    );
    if (other !== undefined) {
      const referenceElementId = typeof other.uses === "number" ? otherTab(other.uses) : TABLE;
      return other.uses === null
        ? [ownRows]
        : [{ ...ownRows, variableStudioReference: { referenceElementId } }];
    }
    if (path.endsWith(`/e/${TABLE}/variables`))
      return onshape.nested ? [ownRows, { ...ownRows, variableStudioReference: {} }] : [ownRows];
    if (path.endsWith("/variables"))
      return [
        ...(onshape.table === null
          ? []
          : [
              {
                variableStudioReference: {
                  referenceElementId: TABLE,
                  referenceDocumentId: "",
                  referenceVersionId: "",
                  configurationIdToValue: null,
                  entireVariableStudio: onshape.inserted === null,
                  variableNames: onshape.inserted ?? [],
                  ...onshape.reference,
                },
                variables:
                  onshape.listed ??
                  onshape.table.filter(({ name }) => onshape.inserted?.includes(name) ?? true),
              },
            ]),
        ...(onshape.hasSecondTable
          ? [{ ...ownRows, variableStudioReference: { referenceElementId: OTHER_TAB } }]
          : []),
        {
          variableStudioReference: null,
          variables: [
            { name: "height", type: "LENGTH", expression: "20 mm", value: onshape.microversion },
          ],
        },
      ];
    if (path.endsWith("/elements"))
      return [
        {
          id: ELEMENT,
          name: "Part Studio 1",
          elementType: onshape.elementType,
          microversionId: onshape.versionsAt.get(pinned ?? "") ?? onshape.tabVersion,
        },
        { id: OTHER_TAB, name: "Part Studio 2", elementType: onshape.elementType },
        { id: TABLE, name: "Sizes", elementType: "VARIABLESTUDIO" },
        ...onshape.others.map(({ name, type }, index) => ({
          id: otherTab(index),
          name,
          elementType: type,
        })),
      ];
    if (path.endsWith("/featurescript"))
      return {
        result: {
          value: Object.entries(onshape.faces).map(([featureId, faces]) => ({
            key: { value: featureId },
            value: { value: faces.map((face) => ({ value: face })) },
          })),
        },
      };
    if (path.startsWith("/parts/") && !onshape.hasParts) return [];
    if (path.startsWith("/parts/"))
      return [
        { partId: "no color", appearance: null, bodyType: "solid" },
        { partId: "surface", appearance: null, bodyType: "sheet" },
        { partId: "curve", appearance: null, bodyType: "wire" },
        { partId: "no body type", appearance: null },
        {
          partId: "JHD",
          bodyType: "solid",
          appearance: { color: { red: 1, green: 2, blue: 3 }, opacity: 255, isGenerated: true },
        },
      ];
    return { from: path };
  };
  const layer = Layer.succeed(OnshapeBridge.OnshapeBridge)({
    call: Effect.fn(function* (call) {
      onshape.calls.push(call);
      yield* onshape.before(call.path);
      if (!onshape.signedIn) return yield* new OnshapeSignedOutError();
      const failure = onshape.fails(call);
      if (failure) return yield* failure;
      const lacksLevel = "accept" in call && onshape.lacks.has(detailOf(call));
      const isRefused = "accept" in call && onshape.refuses.has(detailOf(call));
      const status = lacksLevel ? 404 : isRefused ? 400 : onshape.status(call.path);
      const body = structuredClone(answer(call.path));
      onshape.after(call.path);
      if (status === 200 && "accept" in call)
        return {
          status,
          headers: {},
          bytes: new TextEncoder().encode(
            onshape.emptyShapes ? "" : `${call.path} ${detailOf(call)}`,
          ),
        };
      return {
        status,
        headers: { "x-api-version": onshape.apiVersion },
        body: status === 200 ? body : { message: lacksLevel ? NO_SUCH_LEVEL : "no" },
      } satisfies OnshapeResponse;
    }),
    session: Stream.sync(() =>
      onshape.signedIn
        ? ({ _tag: "signed-in", accountId: ACCOUNT, name: "Someone" } as const)
        : ({ _tag: "signed-out" } as const),
    ),
  });
  return Object.assign(onshape, { layer });
};

const makeModels = Effect.gen(function* () {
  const saves: Array<Parameters<CadModels.CadModels["Service"]["save"]>[0]> = [];
  const drops: Array<ThreadId> = [];
  /** For each synced model: whether the shapes of milestones stay. */
  const stays: Array<boolean> = [];
  const keptChanges = yield* PubSub.unbounded<ThreadId>();
  /** What the synced model is of, as `CadModels` keeps it. */
  const stored: {
    base: CadModelBase | null;
    makers?: ReadonlyMap<string, readonly OnshapeFeatureId[]>;
    partsWithoutShape: number | null;
    /** The milestones and states whose shapes are there. */
    milestones: ReadonlyArray<CadMilestoneId>;
  } = {
    base: null,
    partsWithoutShape: 0,
    milestones: [],
  };
  const hooks = {
    /** Runs once the synced model is gone, before its caller goes on. */
    afterDrop: Effect.void as Effect.Effect<void>,
    saved: [] as { syncedThreadId: ThreadId; modelId: string }[],
    retain: undefined as Parameters<CadModels.CadModels["Service"]["adoptSynced"]>[0]["retain"],
    afterAdopt: Effect.void as Effect.Effect<void>,
    noteDraftShape: ((_input) => Effect.void) as CadModels.CadModels["Service"]["noteDraftShape"],
  };
  const file = (microversionId: OnshapeMicroversionId) => ({
    modelId: "model",
    source: { _tag: "synced", base: null } as const,
    microversionId,
    relativeUrl: "/model",
    byteLength: 1,
  });
  return {
    saves,
    drops,
    stays,
    keptChanges,
    stored,
    hooks,
    layer: Layer.succeed(CadModels.CadModels)({
      read: () => Effect.succeed(file(version(1))),
      save: (input) =>
        Effect.sync(() => {
          saves.push(input);
          if (input.source._tag === "synced") {
            stays.push(input.isSamePart ?? false);
            Object.assign(stored, { base: input.source.base, partsWithoutShape: 0 });
          }
          return file(input.microversionId);
        }),
      noteFaceMakers: ({ base, faceFeatureIds }) =>
        Effect.sync(() => {
          if (stored.base?.microversionId !== base.microversionId) return false;
          if (faceFeatureIds) stored.makers = faceFeatureIds;
          return true;
        }),
      syncedCopies: () => Effect.succeed(hooks.saved),
      adoptSynced: ({ base, from, retain }) =>
        Effect.sync(() => {
          if ("syncedThreadId" in from) {
            if (
              from.modelId !== "model" ||
              !saves.some(
                (save) =>
                  save.threadId === from.syncedThreadId &&
                  save.microversionId === base.microversionId,
              )
            )
              return false;
          } else if ("modelId" in from && from.modelId !== "checked") return false;
          hooks.retain = retain;
          stored.base = base;
          return true;
        }).pipe(Effect.tap(() => hooks.afterAdopt)),
      dropSynced: ({ threadId, base, partsWithoutShape, isSamePart }) =>
        Effect.sync(() => {
          drops.push(threadId);
          stays.push(isSamePart);
          Object.assign(stored, { base, partsWithoutShape });
        }).pipe(Effect.andThen(Effect.suspend(() => hooks.afterDrop))),
      saveLocal: () => Effect.succeed(true),
      keptMilestone: () => Effect.succeed(null),
      noteDraftShape: (input) => hooks.noteDraftShape(input),
      keptMilestones: () => Effect.sync(() => new Set(stored.milestones)),
      keptChanges: Stream.fromPubSub(keptChanges),
      dropLocal: () => Effect.void,
      shapesOf: (_threadId, base) =>
        Effect.sync(() => ({
          onshapePath: null,
          partsWithoutShape: stored.partsWithoutShape ?? 0,
          ...(stored.partsWithoutShape === 0 &&
          stored.base?.elementId === base?.elementId &&
          stored.base?.microversionId === base?.microversionId
            ? ({ synced: "same", storedAt: `${saves.length + drops.length}` } as const)
            : ({ synced: "other", storedAt: null } as const)),
          localRevision: null,
          milestoneId: null,
        })),
      keepPreview: () => Effect.die("unused"),
      lookBatch: () => Effect.die("unused"),
      dropBatch: () => Effect.void,
    }),
  };
});

const ioError = (method: string, target: string, code: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: target,
    cause: Object.assign(new Error(code), { code }),
  });

/** Counts every step that changes the disk, and makes the chosen ones fail the way a full disk does. */
const makeDisk = () => {
  const disk = {
    steps: 0,
    fails: (_step: number): boolean => false,
    failsToRead: (_target: string): boolean => false,
    afterRead: (_target: string): Effect.Effect<void, PlatformError.PlatformError> => Effect.void,
    /** How many more times starting a watch throws, as it does when the system has none left. */
    watchesToRefuse: 0,
    /** Done once a watch has really started. */
    watching: Deferred.makeUnsafe<void>(),
    /** Runs just before a step, as another process could. */
    before: (_target: string): Effect.Effect<void> => Effect.void,
  };
  const step = (method: string, target: string) =>
    Effect.suspend(() => disk.before(target)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          disk.steps += 1;
          return disk.fails(disk.steps)
            ? Effect.fail(ioError(method, target, "ENOSPC"))
            : Effect.void;
        }),
      ),
    );
  const layer = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.make({
        ...fs,
        watch: (target, options) =>
          Stream.suspend(() => {
            if (disk.watchesToRefuse === 0)
              return fs.watch(target, {
                ...options,
                onReady: () => {
                  options?.onReady?.();
                  Deferred.doneUnsafe(disk.watching, Effect.void);
                },
              });
            disk.watchesToRefuse -= 1;
            throw new Error("ENOSPC: System limit for number of file watchers reached");
          }),
        readFile: (target) =>
          disk.failsToRead(target)
            ? Effect.fail(ioError("readFile", target, "EIO"))
            : fs.readFile(target).pipe(Effect.tap(() => disk.afterRead(target))),
        makeDirectory: (target, options) =>
          Effect.andThen(step("makeDirectory", target), fs.makeDirectory(target, options)),
        makeTempDirectory: (options) =>
          Effect.andThen(step("makeTempDirectory", "temp"), fs.makeTempDirectory(options)),
        remove: (target, options) =>
          Effect.andThen(step("remove", target), fs.remove(target, options)),
        rename: (from, to) => Effect.andThen(step("rename", to), fs.rename(from, to)),
        link: (from, to) => Effect.andThen(step("link", to), fs.link(from, to)),
        open: (target, options) =>
          fs.open(target, options).pipe(
            Effect.map((file): FileSystem.File =>
              Object.create(file, {
                // Half the bytes land first, as they do when space runs out.
                writeAll: {
                  value: (bytes: Uint8Array) =>
                    file
                      .writeAll(bytes.subarray(0, bytes.length / 2))
                      .pipe(
                        Effect.andThen(step("write", target)),
                        Effect.andThen(file.writeAll(bytes.subarray(bytes.length / 2))),
                      ),
                },
              }),
            ),
          ),
      }),
    ),
  );
  return Object.assign(disk, { layer });
};

/** A server on its own state directory. Only one mirror may own its files at a time. */
const makeWorld = Effect.gen(function* () {
  const onshape = makeOnshape();
  const models = yield* makeModels;
  const disk = makeDisk();
  /** The message that the thread's agent works on, null while it does not. */
  const request = {
    now: null as MessageId | null,
    /** What it worked on until it stopped. */
    last: null as MessageId | null,
    /** The time of the last question about the past. */
    askedAt: 0,
  };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cad-mirror-" });
  const start = Layer.build(
    Layer.fresh(CadMirror.layer).pipe(
      Layer.provide([onshape.layer, models.layer]),
      Layer.provide(
        Layer.succeed(CadRequests.CadRequests, {
          current: () => Effect.sync(() => request.now),
          at: (_threadId, time) =>
            Effect.sync(() => {
              request.askedAt = time;
              return request.now ?? request.last;
            }),
          textOf: (_threadId, messageId) => Effect.succeed(`Text of ${messageId}`),
        }),
      ),
      Layer.provide(disk.layer),
      Layer.provide(ServerConfig.layerTest(stateRoot, stateRoot)),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
    ),
  ).pipe(Effect.map((context) => Context.get(context, CadMirror.CadMirror)));
  const scope = yield* Effect.scope;
  let lifetime = yield* Scope.fork(scope);
  let mirror = yield* start.pipe(Scope.provide(lifetime));
  const restart = Effect.gen(function* () {
    // A pending shape read can otherwise overwrite the new server's first edit.
    yield* Scope.close(lifetime, Exit.void);
    lifetime = yield* Scope.fork(scope);
    mirror = yield* start.pipe(Scope.provide(lifetime));
    return mirror;
  });
  const directory = LocalCopies.filesDirectory(path, path.join(stateRoot, "userdata"), threadId);
  const workingPath = path.join(directory, "working", "features.json");
  const readWorking = fs
    .readFileString(workingPath)
    .pipe(Effect.map((text): { revision: number; features: OnshapeFeature[] } => JSON.parse(text)));
  return {
    onshape,
    models,
    request,
    disk,
    fs,
    path,
    get mirror() {
      return mirror;
    },
    restart,
    stateRoot,
    directory,
    workingPath,
    readWorking,
    /** What an agent's file tool does: read the file, change it, write it back. */
    editWorking: (change: (features: OnshapeFeature[]) => ReadonlyArray<OnshapeFeature>) =>
      readWorking.pipe(
        Effect.flatMap((file) =>
          fs.writeFileString(
            workingPath,
            JSON.stringify({ ...file, features: change(file.features) }, null, 2),
          ),
        ),
      ),
    /** Text of every working file that was kept aside. */
    keptAside: Effect.gen(function* () {
      const names = yield* fs.readDirectory(path.join(directory, "working"));
      return yield* Effect.forEach(
        names.filter((name) => name !== "features.json"),
        (name) => fs.readFileString(path.join(directory, "working", name)),
      );
    }),
    /** `discardRevision` is the draft revision the user agreed to lose. */
    import: (discardRevision?: number) =>
      mirror.importPartStudio({
        threadId,
        url: URL,
        ...(discardRevision !== undefined && { discardRevision }),
      }),
    startPart: (discardRevision?: number) =>
      mirror.startPart(
        { threadId, ...(discardRevision !== undefined && { discardRevision }) },
        "user",
      ),
    setTarget: (revision: number, url = URL) => mirror.setTarget({ threadId, revision, url }),
    sync: (discardRevision?: number) =>
      mirror.sync({ threadId, ...(discardRevision !== undefined && { discardRevision }) }),
    draft: Effect.suspend(() => mirror.readDraft({ threadId })),
    update: (
      revision: number,
      ...operations: Parameters<CadMirror.CadMirror["Service"]["updateDraft"]>[0]["operations"]
    ) => mirror.updateDraft({ threadId, revision, operations }, "user"),
    /** Gives the draft exactly these values. */
    setValues: (revision: number, ...variableChanges: ReadonlyArray<ReturnType<typeof change>>) =>
      mirror.updateDraft({ threadId, revision, operations: [], variableChanges }, "user"),
    history: Effect.suspend(() => mirror.readHistory({ threadId })),
    version: (revision: number) => mirror.readDraftVersion({ threadId, revision }),
  };
});

const update = (feature: OnshapeFeature) => ({ _tag: "update-feature", feature }) as const;
const requestError = (reason: CadRequestError["reason"]) => new CadRequestError({ reason });
const names = (features: ReadonlyArray<OnshapeFeature>) => features.map((feature) => feature.name);

// Failing disks are the point here, and each one logs an error.
const layerTest = Layer.merge(NodeServices.layer, Logger.layer([]));

it.layer(layerTest, { excludeTestServices: true })("CadMirror", (it) => {
  it.effect("keeps the same feature list across sizes but notices a direct file edit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      const revision = yield* world.import();
      const savedSize = Effect.fnUntraced(function* (revision: number, width: string) {
        const saved = yield* world.mirror.committedSizes({ threadId }).pipe(
          Stream.map(({ draft }) => draft),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* world.setValues(revision, change("width", width));
        return yield* Fiber.join(saved);
      });
      const first = yield* savedSize(revision, "65 mm");
      const other = yield* savedSize(first.revision, "75 mm");
      expect(other.workingFeatures).toBe(first.workingFeatures);
      expect(yield* world.mirror.isCurrentSize(threadId, first)).toBe(false);
      expect(yield* world.mirror.isCurrentSize(threadId, other)).toBe(true);
      const back = yield* savedSize(other.revision, "65 mm");
      const versions = yield* world.history;
      expect(versions[0]?.contentId).toBe(versions[2]?.contentId);
      expect(versions[0]?.contentId).not.toBe(versions[1]?.contentId);
      // Simulate an editor finishing its write just as the saved bytes arrive.
      world.disk.afterRead = (target) => {
        if (target !== world.workingPath) return Effect.void;
        world.disk.afterRead = () => Effect.void;
        const changed = 1_700_000_000;
        return world
          .editWorking((features) => [...features, added("Later")])
          .pipe(Effect.andThen(world.fs.utimes(target, changed, changed)));
      };
      expect(yield* world.mirror.isCurrentSize(threadId, back)).toBe(false);
      const edited = yield* world.draft;
      const next = yield* savedSize(edited.revision, "65 mm");
      expect(next.workingFeatures.at(-1)?.name).toBe("Later");
      expect((yield* world.history)[0]?.contentId).not.toBe(versions[0]?.contentId);
      const again = yield* world.restart;
      expect(yield* again.readDraft({ threadId })).toEqual(next);
    }),
  );

  // If the app exits as soon as a size reaches the worker, its value and
  // undo history must survive without any further action from the panel.
  it.effect("can restart and undo at the first committed size notification", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      const revision = yield* world.import();
      const saved = yield* world.mirror.committedSizes({ threadId }).pipe(
        Stream.map(({ draft }) => draft),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* world.setValues(revision, change("width", "65 mm"));
      const draft = yield* Fiber.join(saved);
      const again = yield* world.restart;
      expect(yield* again.readDraft({ threadId })).toEqual(draft);
      expect(draft.variableChanges).toEqual([change("width", "65 mm")]);
      const [latest] = yield* again.readHistory({ threadId });
      expect(latest?.undoTo).toBe(revision);
      const old = yield* again.readDraftVersion({ threadId, revision });
      yield* again.updateDraft(
        {
          threadId,
          revision: draft.revision,
          operations: [],
          variableChanges: old.variableChanges ?? [],
        },
        "user",
      );
      expect((yield* again.readDraft({ threadId })).variableChanges).toEqual([]);
    }),
  );

  // A switch must not overwrite a newer edit, mix feature ids, lose a version on restart,
  // or fork a shared value. A step on a hidden tab must not undo a later, unrelated edit.
  it.effect("keeps each assembly tab and one history through switches and a restart", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      const pick = (url: string, revision: number) =>
        world.mirror.importPartStudio(
          { threadId, url },
          {
            revision,
            during: (replace) => replace,
            picked: true,
          },
        );
      const first = yield* world.import();
      const a = yield* world.update(first, update(renamed(sketch, "Left")));
      const shared = yield* world.setValues(a.revision, change("width", "65 mm"));
      const other = URL.replace(ELEMENT, OTHER_TAB);
      expect(yield* Effect.flip(pick(other, a.revision))).toEqual(requestError("draft-changed"));
      const second = yield* pick(other, shared.revision);
      expect((yield* world.draft).variableChanges).toEqual([change("width", "65 mm")]);
      const b = yield* world.update(second, update(renamed(sketch, "Right")));
      const back = yield* pick(URL, b.revision);
      expect(yield* Effect.flip(world.update(second, update(sketch)))).toEqual(
        requestError("draft-changed"),
      );
      const again = yield* world.restart;
      const all = again.readDocument({ threadId });
      const namesNow = Effect.map(all, (tabs) => tabs.map((tab) => tab.workingFeatures[1]?.name));
      expect(yield* namesNow).toEqual(["Left", "Right"]);
      const step = (revision: number, step: "undo" | "redo" | "undo-part") =>
        again.updateDraft({ threadId, revision, operations: [], step }, "user");
      const undo = yield* step(back, "undo");
      expect(yield* namesNow).toEqual(["Left", sketch.name]);
      const noValue = yield* step(undo.revision, "undo");
      expect((yield* all).map((tab) => tab.variableChanges)).toEqual([[], []]);
      const restored = yield* step(noValue.revision, "redo");
      const both = yield* step(restored.revision, "redo");
      expect(yield* namesNow).toEqual(["Left", "Right"]);
      const justLeft = yield* step(both.revision, "undo-part");
      expect((yield* all).map((tab) => tab.variableChanges)).toEqual([[], []]);
      yield* step(justLeft.revision, "undo-part");
      expect(yield* namesNow).toEqual([sketch.name, "Right"]);
      expect(yield* Effect.flip(world.startPart())).toEqual(requestError("draft-has-edits"));
    }),
  );

  // Syncing one tab must not replay the old base through document undo, overwrite a parked tab's
  // version file, lose an interleaved step or move the placement identity to the wrong part.
  it.effect("rebases the selected tab through document undo and redo after restart", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const pick = (url: string, revision: number) =>
        world.mirror.importPartStudio(
          { threadId, url },
          { revision, during: (replace) => replace, picked: true },
        );
      const first = yield* world.import();
      const left = yield* world.update(first, update(renamed(sketch, "Left")));
      const other = URL.replace(ELEMENT, OTHER_TAB);
      const second = yield* pick(other, left.revision);
      const right = yield* world.update(second, update(renamed(sketch, "Right")));
      const back = yield* pick(URL, right.revision);
      const last = yield* world.update(back, update(renamed(fillet, "Round")));
      const undone = yield* world.mirror.updateDraft(
        { threadId, revision: last.revision, operations: [], step: "undo" },
        "user",
      );
      world.onshape.edit(base.with(2, renamed(extrude, "From main")));
      yield* world.mirror.sync({ threadId, keep: { revision: undone.revision } });
      const again = yield* world.restart;
      const all = again.readDocument({ threadId });
      const step = (way: "undo" | "redo") =>
        Effect.gen(function* () {
          const { revision } = yield* again.readDraft({ threadId });
          yield* again.updateDraft({ threadId, revision, operations: [], step: way }, "user");
        });
      const check = (a: string, b: string, round: string) =>
        Effect.gen(function* () {
          const [one, two] = yield* all;
          expect(names(one!.workingFeatures)).toEqual([variable.name, a, "From main", round]);
          expect(names(two!.workingFeatures)).toEqual([
            variable.name,
            b,
            extrude.name,
            fillet.name,
          ]);
          expect(one!.placementSince).toBe(first);
          expect(two!.placementSince).toBeUndefined();
        });
      yield* check("Left", "Right", fillet.name);
      yield* step("redo");
      yield* check("Left", "Right", "Round");
      yield* step("undo");
      yield* step("undo");
      yield* check("Left", sketch.name, fillet.name);
      yield* step("undo");
      yield* check(sketch.name, sketch.name, fillet.name);
      yield* step("redo");
      yield* step("redo");
      yield* check("Left", "Right", fillet.name);
    }),
  );

  // A late reply must not clear a newer edit. A verified refresh at the exact click
  // revision must clear all sent tabs, even when the selected one has no feature edits.
  it.effect("refreshes only the exact document that was sent", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      const first = yield* world.import();
      const a = yield* world.update(first, update(renamed(sketch, "Left")));
      const second = yield* world.mirror.importPartStudio(
        { threadId, url: URL.replace(ELEMENT, OTHER_TAB) },
        { revision: a.revision, during: (replace) => replace, picked: true },
      );
      expect((yield* world.draft).otherParts?.[0]?.count).toBe(1);
      const last = yield* world.setValues(second, change("width", "65 mm"));
      const all = world.mirror.readDocument({ threadId });
      expect((yield* all).map((t) => t.variableChanges)).toEqual([
        [change("width", "65 mm")],
        [change("width", "65 mm")],
      ]);
      world.onshape.edit(base);
      const refresh = (discardRevision: number) =>
        world.mirror.sync({
          threadId,
          discardRevision,
          expectedMicroversionId: world.onshape.microversion,
        });
      expect(yield* Effect.flip(refresh(second))).toEqual(requestError("draft-changed"));
      expect(yield* all).toHaveLength(2);
      yield* refresh(last.revision);
      expect(yield* all).toHaveLength(1);
      expect((yield* world.draft).variableChanges).toEqual([]);
    }),
  );

  // Both tabs must show the same base after restart. A decision about width must never
  // discard another row or let a parked undo step put a discarded width back.
  it.effect.each(["independent", "local", "main", "equal"] as const)(
    "syncs a shared table by variable across a parked edit and restart: %s",
    (use) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        const first = yield* world.update(yield* world.import(), update(renamed(sketch, "Left")));
        const width = change("width", "65 mm");
        const half = change("half", "#width / 3");
        const left = yield* world.setValues(first.revision, width, half);
        const revision = yield* world.mirror.importPartStudio(
          { threadId, url: URL.replace(ELEMENT, OTHER_TAB) },
          { revision: left.revision, picked: true, during: (replace) => replace },
        );
        yield* world.mirror.status({ threadId }).pipe(
          Stream.filter(({ syncing }) => !syncing),
          Stream.runHead,
        );
        const before = yield* world.mirror.readDocument({ threadId });
        const saved = world.models.saves.length;
        const incoming = [
          use === "independent" ? SIZES[0]! : row("width", use === "equal" ? "65 mm" : "42 mm"),
          row("height", "35 mm"),
          SIZES[2]!,
        ];
        world.onshape.editTable(incoming);
        const microversionId = world.onshape.microversion;
        world.onshape.calls.length = 0;
        const sync = world.mirror.sync({ threadId, keep: { revision } });
        if (use === "local" || use === "main") {
          expect(yield* Effect.flip(sync)).toMatchObject({
            reason: "draft-has-edits",
            syncConflict: {
              microversionId,
              conflicts: [{ _tag: "variable-value", name: "width", local: "65 mm", main: "42 mm" }],
            },
          });
          expect(yield* world.mirror.readDocument({ threadId })).toEqual(before);
          expect(world.models.saves).toHaveLength(saved);
          expect(world.onshape.calls.some(({ path }) => path.endsWith("/gltf"))).toBe(false);
          yield* world.mirror.sync({
            threadId,
            keep: { revision, resolution: { microversionId, use } },
          });
        } else yield* sync;
        const again = yield* world.restart;
        const check = (changes: CadDraft["variableChanges"]) =>
          Effect.gen(function* () {
            const tabs = yield* again.readDocument({ threadId });
            expect(tabs).toHaveLength(2);
            for (const tab of tabs) {
              expect(tab.manifest?.source.microversionId).toBe(microversionId);
              expect(tab.variableStudios[0]?.variables).toEqual(incoming);
              expect(tab.variableTables[0]?.variables[1]?.expression).toBe("35 mm");
              expect(tab.variableChanges).toEqual(changes);
            }
            expect(tabs[1]?.workingFeatures[1]?.name).toBe("Left");
            return tabs[0]!.revision;
          });
        const kept = use === "main" || use === "equal" ? [half] : [width, half];
        const step = (revision: number, step: "undo" | "redo") =>
          again.updateDraft({ threadId, revision, operations: [], step }, "user");
        yield* step(yield* check(kept), "undo");
        yield* step(yield* check([]), "redo");
        yield* check(kept);
      }),
  );

  // A feature edit alone leaves its tab pinned. A stale shared step, even one in a
  // parked tab's latest file, must not prevent an explicit history restart.
  it.effect.each(["features only", "removed row", "main moved"] as const)(
    "handles parked variable history when %s",
    (situation) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        const pick = (url: string, revision: number) =>
          world.mirror.importPartStudio(
            { threadId, url },
            { revision, picked: true, during: (replace) => replace },
          );
        const first = yield* world.update(yield* world.import(), update(renamed(sketch, "Left")));
        const right = URL.replace(ELEMENT, OTHER_TAB);
        const second = yield* world.update(
          yield* pick(right, first.revision),
          update(renamed(sketch, "Right")),
        );
        if (situation === "features only") {
          world.onshape.table = [SIZES[0]!, row("height", "35 mm"), SIZES[2]!];
          world.onshape.edit(base.with(2, renamed(extrude, "From main")));
          yield* world.mirror.sync({ threadId, keep: { revision: second.revision } });
          const [active, parked] = yield* world.mirror.readDocument({ threadId });
          expect(active!.workingFeatures[2]?.name).toBe("From main");
          expect(parked!.workingFeatures[2]?.name).toBe(extrude.name);
          return;
        }
        const left = yield* world.setValues(
          yield* pick(URL, second.revision),
          change("width", "65 mm"),
        );
        const back = yield* pick(right, left.revision);
        if (situation === "main moved") {
          world.onshape.editTable([SIZES[0]!, row("height", "35 mm"), SIZES[2]!]);
          const before = yield* world.mirror.readDocument({ threadId });
          world.onshape.after = (path) => {
            if (path.endsWith(`/e/${ELEMENT}/variables`)) world.onshape.editTable(SIZES);
          };
          const sync = world.mirror.sync({ threadId, keep: { revision: back } });
          expect(yield* Effect.flip(sync)).toEqual(requestError("main-keeps-changing"));
          expect(yield* world.mirror.readDocument({ threadId })).toEqual(before);
          return;
        }
        const { revision } = yield* world.setValues(back);
        world.onshape.editTable(SIZES.slice(1));
        const restartHistoryAt = world.onshape.microversion;
        expect(
          yield* Effect.flip(world.mirror.sync({ threadId, keep: { revision } })),
        ).toMatchObject({
          reason: "draft-has-edits",
          syncHistoryAt: restartHistoryAt,
        });
        yield* world.mirror.sync({ threadId, keep: { revision, restartHistoryAt } });
        const tabs = yield* (yield* world.restart).readDocument({ threadId });
        expect(tabs.map((tab) => tab.workingFeatures[1]?.name)).toEqual(["Right", "Left"]);
        expect(tabs.map((tab) => tab.variableChanges)).toEqual([[], []]);
      }),
  );

  // A later edit from another part to the same row must be undone first.
  it.effect("document drafts: do not offer independent undo across a shared row", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      const pick = (url: string, revision: number) =>
        world.mirror.importPartStudio(
          { threadId, url },
          { revision, picked: true, during: (replace) => replace },
        );
      const first = yield* world.setValues(yield* world.import(), change("width", "65 mm"));
      const other = yield* pick(URL.replace(ELEMENT, OTHER_TAB), first.revision);
      const second = yield* world.setValues(other, change("width", "75 mm"));
      const revision = yield* pick(URL, second.revision);
      expect((yield* world.draft).documentHistory?.undoPart).toBe(false);
      yield* world.mirror.updateDraft({ threadId, revision, operations: [], step: "undo" }, "user");
      expect((yield* world.draft).documentHistory?.undoPart).toBe(true);
      expect((yield* world.draft).variableChanges).toEqual([change("width", "65 mm")]);
    }),
  );

  it.effect("never parks work in another workspace or when the placement guard fails", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const first = yield* world.import();
      const { revision } = yield* world.update(first, update(renamed(sketch, "Keep")));
      const other = URL.replace(ELEMENT, OTHER_TAB);
      const pick = (url: string, blocked: boolean) =>
        world.mirror.importPartStudio(
          { threadId, url },
          {
            revision,
            picked: true,
            during: (replace) => (blocked ? requestError("places-changed") : replace),
          },
        );
      expect(yield* Effect.flip(pick(other, true))).toEqual(requestError("places-changed"));
      expect(yield* Effect.flip(pick(other.replace(WORKSPACE, "b".repeat(24)), false))).toEqual(
        requestError("draft-has-edits"),
      );
      expect((yield* world.draft).revision).toBe(revision);
    }),
  );

  // Ways this can go wrong: something is asked of Onshape; edits are dropped unasked; an import that
  // is still running replaces the new part; undo leads back into the old one, or an older view of the
  // draft can write to the new one; the old model stays; a restart loses the part.
  describe("a part started here", () => {
    it.effect("is edited, undone and kept over a restart without a call to Onshape", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.signedIn = false;
        yield* world.startPart();
        const started = yield* world.draft;
        expect(started).toMatchObject({ manifest: null, baseFeatures: [], operations: [] });

        const add = { _tag: "add-feature", feature: added("first"), afterFeatureId: null } as const;
        const { revision } = yield* world.update(started.revision, add);
        yield* world.editWorking((features) => [...features, added("by an agent")]);
        const draft = yield* world.draft;
        expect(draft.revision).toBeGreaterThan(revision);
        expect(names(draft.workingFeatures)).toEqual(["first", "by an agent"]);
        expect(draft.operations.map(({ _tag }) => _tag)).toEqual(["add-feature", "add-feature"]);
        const [latest] = yield* world.history;
        expect(latest?.undoTo).toBe(revision);

        const again = yield* world.restart;
        expect(yield* again.readDraft({ threadId })).toEqual(draft);
        const status = yield* again.status({ threadId }).pipe(Stream.runHead);
        expect(Option.getOrThrow(status).copy).toMatchObject({ onshape: null, operationCount: 2 });
        expect(world.onshape.calls).toEqual([]);
      }),
    );

    // N6: names and colors of parts are part of the draft, and go wherever it goes.
    it.effect("N6 an undo leads back to a name that was given after a color", () =>
      Effect.gen(function* () {
        const { mirror, ...world } = yield* makeWorld;
        yield* world.startPart();
        const add = { _tag: "add-feature", feature: added("first"), afterFeatureId: null } as const;
        const first = yield* world.update((yield* world.draft).revision, add);
        const given = { min: [0, 0, 0], max: [1, 1, 1], count: 1 };
        const look = {
          color: [1, 2, 3],
          given,
          madeBy: added("first").featureId,
          nth: 0,
          name: "Plate",
        };
        const named = yield* mirror.updateDraft(
          {
            threadId,
            revision: first.revision,
            operations: [],
            partLooks: [look as unknown as CadPartLook],
          },
          "agent",
        );
        const second = { ...add, feature: added("second") };
        const { revision } = yield* world.update(named.revision, second);
        const { partLooks = [] } = yield* mirror.readDraftVersion({
          threadId,
          revision: named.revision,
        });
        const gone = { _tag: "delete-feature", featureId: added("second").featureId } as const;
        yield* mirror.updateDraft({ threadId, revision, operations: [gone], partLooks }, "user");
        expect((yield* world.history)[0]).toMatchObject({
          undoTo: first.revision,
          redoTo: revision,
        });
      }),
    );

    it.effect(
      "keeps the names of parts through milestones, a new place and a deleted feature",
      () =>
        Effect.gen(function* () {
          const { mirror, ...world } = yield* makeWorld;
          const looksNow = Effect.map(world.draft, ({ partLooks }) => partLooks);
          yield* world.startPart();
          const add = (id: string) =>
            ({ _tag: "add-feature", feature: added(id), afterFeatureId: null }) as const;
          const first = yield* world.update((yield* world.draft).revision, add("first"));
          const milestone = yield* mirror.saveMilestone(
            { threadId, revision: first.revision, name: "Bare" },
            "user",
          );
          const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
          const look = { madeBy: added("first").featureId, nth: 0, name: "Side plate", given };
          const nameIt = (revision: number, ...partLooks: ReadonlyArray<CadPartLook>) =>
            mirror.updateDraft({ threadId, revision, operations: [], partLooks }, "agent");
          // Of two for one body the last counts, and one of no feature goes.
          const named = yield* nameIt(first.revision, { ...look, name: "Plate" }, look, {
            ...look,
            madeBy: added("nothing").featureId,
          });
          expect(yield* looksNow).toEqual([look]);
          const status = yield* mirror.status({ threadId }).pipe(Stream.runHead);
          expect(Option.getOrThrow(status).copy?.operationCount).toBe(2);
          const again = yield* world.restart;
          expect((yield* again.readDraft({ threadId })).partLooks).toEqual([look]);

          const { milestoneId } = milestone;
          const bare = yield* again.restoreMilestone({
            threadId,
            milestoneId,
            revision: named.revision,
          });
          expect(yield* looksNow).toBeUndefined();
          // What the draft was before is a milestone of its own, with the name.
          const kept = yield* again.milestones({ threadId }).pipe(Stream.runHead);
          const before = Option.getOrThrow(kept).find(({ name }) => name === null)!;
          const back = { threadId, milestoneId: before.milestoneId, revision: bare.revision };
          const { revision } = yield* again.restoreMilestone(back);
          expect(yield* looksNow).toEqual([look]);

          world.onshape.edit([]);
          const placed = yield* world.setTarget(revision);
          expect(yield* world.draft).toMatchObject({ partLooks: [look], baseFeatures: [] });
          yield* world.sync();
          expect(yield* looksNow).toEqual([look]);

          const gone = { _tag: "delete-feature", featureId: look.madeBy } as const;
          yield* world.update((yield* world.draft).revision, gone);
          expect(yield* looksNow).toBeUndefined();
          const { revision: at } = placed;
          expect((yield* again.readDraftVersion({ threadId, revision: at })).partLooks).toEqual([
            look,
          ]);
        }),
    );

    // G5, G7: what an agent only started is no edit of its, nor is what the user then draws in it.
    it.effect("says when an agent last changed it, not when one started it", () =>
      Effect.gen(function* () {
        const { mirror, ...world } = yield* makeWorld;
        const editedAt = mirror.status({ threadId }).pipe(
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status).copy?.agentEditedAt),
        );
        yield* mirror.startPart({ threadId }, "agent");
        expect(yield* editedAt).toBeUndefined();
        const add = (id: string) =>
          ({ _tag: "add-feature", feature: added(id), afterFeatureId: null }) as const;
        const mine = yield* world.update((yield* world.draft).revision, add("first"));
        expect(yield* editedAt).toBeUndefined();
        const operations = [add("second")];
        const theirs = { threadId, revision: mine.revision, operations };
        const { revision } = yield* mirror.updateDraft(theirs, "agent");
        const at = yield* editedAt;
        expect(at).toBeDefined();
        yield* world.update(revision, add("third"));
        expect(yield* editedAt).toBe(at);
      }),
    );

    it.effect("cannot be synced", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.startPart();
        const { revision } = yield* world.draft;
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("not-in-onshape"));
        expect(yield* Effect.flip(world.sync(revision))).toEqual(requestError("not-in-onshape"));
        expect((yield* world.draft).revision).toBe(revision);
        expect(world.onshape.calls).toEqual([]);
      }),
    );

    it.effect("replaces a synced copy, its model and its history, and no edits unasked", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const synced = yield* world.draft;
        const { revision } = yield* world.update(
          synced.revision,
          update(renamed(sketch, "edited")),
        );
        expect(yield* Effect.flip(world.startPart())).toEqual(requestError("draft-has-edits"));
        expect(yield* Effect.flip(world.startPart(synced.revision))).toEqual(
          requestError("draft-changed"),
        );
        expect((yield* world.draft).operations).toHaveLength(1);
        expect(world.models.drops).toEqual([]);

        yield* world.startPart(revision);
        const started = yield* world.draft;
        expect(started).toMatchObject({ manifest: null, workingFeatures: [], variableTables: [] });
        expect(started.revision).toBeGreaterThan(revision);
        expect(world.models.drops).toEqual([threadId]);
        expect(yield* world.history).toMatchObject([{ undoTo: null, redoTo: null }]);
        expect(yield* Effect.flip(world.update(revision, update(renamed(sketch, "late"))))).toEqual(
          requestError("draft-changed"),
        );
      }),
    );

    it.effect("waits for an import that is still running, and is not replaced by it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const [reading, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        world.onshape.before = (path) =>
          path.endsWith("/features")
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(answer)))
            : Effect.void;
        const importing = yield* Effect.forkChild(world.import());
        yield* Deferred.await(reading);
        const starting = yield* Effect.forkChild(world.startPart());
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(importing);
        yield* Fiber.join(starting);
        expect((yield* world.draft).manifest).toBeNull();
      }),
    );

    it.effect("is saved even when the client disconnects halfway", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const [dropped, goOn] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        world.models.hooks.afterDrop = Deferred.succeed(dropped, undefined).pipe(
          Effect.andThen(Deferred.await(goOn)),
        );
        const starting = yield* Effect.forkChild(world.startPart());
        yield* Deferred.await(dropped);
        const leaving = yield* Effect.forkChild(Fiber.interrupt(starting));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(goOn, undefined);
        yield* Fiber.join(leaving);
        expect((yield* world.draft).manifest).toBeNull();
      }),
    );

    it.effect("is started by an agent only where there is none, damaged ones included", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const draft = yield* world.draft;
        const start = (discardRevision?: number) =>
          world.mirror.startPart(
            { threadId, ...(discardRevision !== undefined && { discardRevision }) },
            "agent",
          );
        expect(yield* Effect.flip(start())).toEqual(requestError("draft-has-edits"));
        expect(yield* Effect.flip(start(draft.revision))).toEqual(requestError("draft-has-edits"));
        expect(yield* world.draft).toEqual(draft);
        const file = world.path.join(world.directory, "..", "local-copy.json");
        yield* world.fs.writeFileString(file, "{");
        const restarted = yield* world.restart;
        const again = restarted.startPart({ threadId, discardRevision: draft.revision }, "agent");
        expect(yield* Effect.flip(again)).toEqual(requestError("storage-failed"));
        expect(yield* world.fs.readFileString(file)).toBe("{");
      }),
    );

    // Ways setting its place can go wrong: features or history are lost, whether it is refused or not;
    // it goes to a Part Studio that is not empty, or was not when it was read; an older view can still
    // send it to the old place; the wrong account is saved with it.
    it.effect("gets a place in Onshape and keeps its features and history", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([]);
        yield* world.startPart();
        const { revision } = yield* world.update((yield* world.draft).revision, {
          _tag: "add-feature",
          feature: added("first"),
          afterFeatureId: null,
        });
        const { milestoneId } = yield* world.mirror.saveMilestone(
          { threadId, revision, name: "Before it had a place" },
          "user",
        );
        const before = yield* world.history;
        const set = yield* world.setTarget(revision);
        expect(set.revision).toBeGreaterThan(revision);

        const draft = yield* world.draft;
        expect(draft.manifest).toMatchObject({
          name: "Part Studio 1",
          accountId: ACCOUNT,
          source: { documentId: DOCUMENT, elementId: ELEMENT, microversionId: version(2) },
        });
        expect(draft).toMatchObject({ revision: set.revision, baseFeatures: [] });
        expect(names(draft.workingFeatures)).toEqual(["first"]);
        const [latest, ...older] = yield* world.history;
        expect(older).toEqual(before);
        expect(latest).toMatchObject({ undoTo: before[0]!.undoTo, author: "user" });
        expect(world.models.saves).toEqual([]);
        expect(world.onshape.calls.every(({ accountId }) => accountId === ACCOUNT)).toBe(true);
        const late = update(renamed(added("first"), "late"));
        expect(yield* Effect.flip(world.update(revision, late))).toEqual(
          requestError("draft-changed"),
        );
        yield* world.sync();
        expect(names((yield* world.draft).workingFeatures)).toEqual(["first"]);

        // It is the same part, so its milestones go along.
        const edited = yield* world.update((yield* world.draft).revision, {
          _tag: "add-feature",
          feature: added("second"),
          afterFeatureId: null,
        });
        yield* world.mirror.restoreMilestone({ threadId, milestoneId, revision: edited.revision });
        const back = yield* world.draft;
        expect(names(back.workingFeatures)).toEqual(["first"]);
        expect(back.manifest?.source.elementId).toBe(ELEMENT);
        // The place can still change until the first merge, so a milestone does not name it.
        const later = { threadId, revision: back.revision, name: "Linked, not merged" };
        expect(yield* world.mirror.saveMilestone(later, "user")).toMatchObject({
          source: null,
          partStudio: null,
          canRestore: true,
        });
      }),
    );

    it.effect("keeps its old place, or none, when a new one is refused", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.startPart();
        const { revision } = yield* world.draft;
        const refused = (url?: string) => Effect.flip(world.setTarget(revision, url));
        const full = new CadTargetNotEmptyError({ featureCount: base.length });
        expect(yield* refused()).toEqual(full);
        expect(yield* refused("not a link")).toEqual(requestError("not-a-part-studio"));
        world.onshape.elementType = "ASSEMBLY";
        expect(yield* refused()).toEqual(requestError("not-a-part-studio"));
        world.onshape.elementType = "PARTSTUDIO";
        world.onshape.signedIn = false;
        expect(yield* refused()).toEqual(new OnshapeSignedOutError());
        world.onshape.signedIn = true;
        expect(yield* world.draft).toMatchObject({ manifest: null, revision });

        world.onshape.edit([]);
        const linked = yield* world.setTarget(revision);
        world.onshape.edit(base);
        expect(yield* refused()).toEqual(requestError("draft-changed"));
        expect(yield* Effect.flip(world.setTarget(linked.revision))).toEqual(full);
        expect((yield* world.draft).manifest?.source.microversionId).toBe(version(2));
      }),
    );

    it.effect("does not count as empty when features arrive while it is read", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([]);
        yield* world.startPart();
        let isFirst = true;
        world.onshape.after = (path) => {
          if (!path.endsWith("/variables") || !isFirst) return;
          isFirst = false;
          world.onshape.edit(base);
        };
        const { revision } = yield* world.draft;
        expect(yield* Effect.flip(world.setTarget(revision))).toEqual(
          new CadTargetNotEmptyError({ featureCount: base.length }),
        );
        expect((yield* world.draft).manifest).toBeNull();
      }),
    );

    it.effect("gets no other place while it is edited, or once it has a base", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const { revision } = yield* world.draft;
        const asked = world.onshape.calls.length;
        expect(yield* Effect.flip(world.setTarget(revision))).toEqual(
          requestError("already-in-onshape"),
        );
        expect(world.onshape.calls).toHaveLength(asked);

        yield* world.startPart();
        world.onshape.edit([]);
        world.onshape.before = (path) =>
          path.endsWith("/features")
            ? world.editWorking((features) => [...features, added("meanwhile")]).pipe(Effect.orDie)
            : Effect.void;
        expect(yield* Effect.flip(world.setTarget((yield* world.draft).revision))).toEqual(
          requestError("draft-changed"),
        );
        const draft = yield* world.draft;
        expect(draft.manifest).toBeNull();
        expect(names(draft.workingFeatures)).toEqual(["meanwhile"]);
      }),
    );

    // W4 and W6 of the send from the robot: nobody asked for this import by itself.
    it.effect("gives way to the import of a send only as the send knew it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror } = world;
        /** While Onshape answers the import, which has looked at the copy once by then. */
        const meanwhile = (work: Effect.Effect<void>) => {
          let isDone = false;
          onshape.before = (path) => {
            if (isDone || !path.endsWith("/features")) return Effect.void;
            isDone = true;
            return work;
          };
        };
        const kept = Effect.gen(function* () {
          const { manifest, workingFeatures } = yield* world.draft;
          return { manifest, names: names(workingFeatures) };
        });

        // Opened or started since the send found none. Either waits for an import that is running.
        yield* world.startPart();
        const during = <A, E>(replace: Effect.Effect<A, E>) => replace;
        const none = { revision: null, during };
        const refused = yield* Effect.flip(mirror.importPartStudio({ threadId, url: URL }, none));
        expect(refused).toEqual(requestError("draft-changed"));
        expect(yield* kept).toEqual({ manifest: null, names: [] });

        // Without edits an ordinary import takes its place, and this one only at that revision.
        const { revision } = yield* world.draft;
        const input = { threadId, url: URL, discardRevision: revision };
        meanwhile(
          world.editWorking((features) => [...features, added("meanwhile")]).pipe(Effect.orDie),
        );
        const edited = mirror.importPartStudio(input, { revision, during });
        expect(yield* Effect.flip(edited)).toEqual(requestError("draft-changed"));
        expect(yield* kept).toEqual({ manifest: null, names: ["meanwhile"] });

        // What it was for has changed.
        const now = { ...input, discardRevision: (yield* world.draft).revision };
        let isGone = false;
        /** What the file says before and after the replacement, which is all within. */
        const within: number[] = [];
        const noted = world.readWorking.pipe(
          Effect.map(({ revision }) => void within.push(revision)),
          Effect.orDie,
        );
        meanwhile(Effect.sync(() => void (isGone = true)));
        const only = {
          revision: now.discardRevision,
          during: <A, E>(replace: Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              if (isGone) return yield* requestError("places-changed");
              yield* noted;
              return yield* Effect.tap(replace, noted);
            }),
        };
        expect(yield* Effect.flip(mirror.importPartStudio(now, only))).toEqual(
          requestError("places-changed"),
        );
        expect(yield* kept).toEqual({ manifest: null, names: ["meanwhile"] });

        // Edits that cannot be read are no revision of the draft, and must not go unseen either.
        isGone = false;
        const file = yield* world.fs.readFileString(world.workingPath);
        meanwhile(world.fs.writeFileString(world.workingPath, "{ half an edit").pipe(Effect.orDie));
        expect(yield* Effect.flip(mirror.importPartStudio(now, { ...only, during }))).toEqual(
          requestError("draft-changed"),
        );
        expect(yield* world.fs.readFileString(world.workingPath)).toBe("{ half an edit");
        yield* world.fs.writeFileString(world.workingPath, file);
        // Nor those that somebody made from an older draft, which are kept in a file of their own.
        const older = JSON.stringify({ ...JSON.parse(file), revision: 0 });
        meanwhile(world.fs.writeFileString(world.workingPath, older).pipe(Effect.orDie));
        expect(yield* Effect.flip(mirror.importPartStudio(now, { ...only, during }))).toEqual(
          requestError("draft-changed"),
        );
        expect(yield* kept).toEqual({ manifest: null, names: ["meanwhile"] });
        expect(yield* world.keptAside).toEqual([older]);
        const working = world.path.join(world.directory, "working");
        for (const name of yield* world.fs.readDirectory(working))
          if (name !== "features.json") yield* world.fs.remove(world.path.join(working, name));

        onshape.before = () => Effect.void;
        within.length = 0;
        const opened = yield* mirror.importPartStudio(now, only);
        const draft = yield* world.draft;
        expect(draft.revision).toBe(opened);
        expect(within).toEqual([now.discardRevision, opened]);
        expect(draft.manifest).not.toBeNull();
      }),
    );

    // Ways a shape that follows its copy can go wrong: the send waits for it all the same; nobody sees that it is still
    // coming; it is stored for another copy; or one that never came counts as there, and is never asked for again.
    // Only a shape may still be coming for Send. A concurrent sync must hold Send, even if the shape finishes.
    const forSend = { revision: null, during: <A, E>(replace: Effect.Effect<A, E>) => replace };
    const statusUntil = (world: Effect.Success<typeof makeWorld>, isSyncing: boolean) =>
      world.mirror.status({ threadId }).pipe(
        Stream.filter(({ syncing }) => syncing === isSyncing),
        Stream.runHead,
        Effect.map((status) => Option.getOrThrow(status).copy!),
      );
    it.effect("ends the import of a send with the features, and the shape follows", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, models } = world;
        onshape.table = SIZES;
        const answer = yield* Deferred.make<void>();
        onshape.before = (path) => (path.endsWith("/gltf") ? Deferred.await(answer) : Effect.void);
        yield* mirror.importPartStudio({ threadId, url: URL }, forSend);
        expect(names((yield* world.draft).workingFeatures)).toEqual(names(base));
        expect(models.saves).toEqual([]);
        expect(yield* statusUntil(world, true)).toMatchObject({
          faceMakersKnown: false,
          readingShapeOnly: true,
        });
        // Its own table and the one it uses, and no word to the other tabs.
        expect(onshape.calls.filter(({ path }) => path.endsWith("/variables"))).toHaveLength(2);
        yield* Deferred.succeed(answer, undefined);
        const done = yield* statusUntil(world, false);
        expect(done).toMatchObject({ faceMakersKnown: true });
        expect(done).not.toHaveProperty("readingShapeOnly");
        expect(models.saves).toHaveLength(1);
        // It is known by now, so an unchanged main costs no other look at it.
        yield* world.sync();
        expect(models.saves).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
    it.effect("keeps a sync distinct from the shape that follows a copy", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const shape = yield* Deferred.make<void>();
        const reached = yield* Deferred.make<void>();
        const version = yield* Deferred.make<void>();
        world.onshape.before = (path) =>
          path.endsWith("/gltf") ? Deferred.await(shape) : Effect.void;
        yield* world.mirror.importPartStudio({ threadId, url: URL }, forSend);
        world.onshape.before = (path) => {
          if (path.endsWith("/gltf")) return Deferred.await(shape);
          if (path.endsWith("/currentmicroversion"))
            return Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(version)),
            );
          return Effect.void;
        };
        const syncing = yield* Effect.forkChild(world.sync());
        yield* Deferred.await(reached);
        expect(yield* statusUntil(world, true)).not.toHaveProperty("readingShapeOnly");
        yield* Deferred.succeed(shape, undefined);
        yield* world.mirror.status({ threadId }).pipe(
          Stream.filter(({ copy }) => copy?.faceMakersKnown === true),
          Stream.runHead,
        );
        expect(yield* statusUntil(world, true)).not.toHaveProperty("readingShapeOnly");
        yield* Deferred.succeed(version, undefined);
        yield* Fiber.join(syncing);
        expect(yield* statusUntil(world, false)).not.toHaveProperty("readingShapeOnly");
      }).pipe(Effect.scoped),
    );
    it.effect("stores the shape that follows for no other copy", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, models } = world;
        const answer = yield* Deferred.make<void>();
        const first = `/m/${onshape.microversion}/`;
        onshape.before = (path) =>
          path.includes(first) && path.endsWith("/gltf") ? Deferred.await(answer) : Effect.void;
        yield* mirror.importPartStudio({ threadId, url: URL }, forSend);
        onshape.edit([variable, sketch, extrude]);
        yield* world.sync();
        yield* Deferred.succeed(answer, undefined);
        yield* statusUntil(world, false);
        expect(models.saves.map(({ microversionId }) => microversionId)).toEqual([version(2)]);
      }).pipe(Effect.scoped),
    );
    it.effect("leaves a shape alone that a sync of the same version has brought meanwhile", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, models } = world;
        const [reached, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        // Hold the first reader after the shared download, just before it can save.
        onshape.before = (path) =>
          path.endsWith("/featurescript")
            ? Effect.flatMap(Deferred.succeed(reached, undefined), (isFirst) =>
                isFirst ? Deferred.await(answer) : Effect.void,
              )
            : Effect.void;
        yield* mirror.importPartStudio({ threadId, url: URL }, forSend);
        yield* Deferred.await(reached);
        yield* world.sync();
        // The first one is not waited for any more, though Onshape still owes its answer.
        expect(yield* statusUntil(world, false)).toMatchObject({ faceMakersKnown: true });
        expect(models.saves).toHaveLength(1);
        yield* Deferred.succeed(answer, undefined);
        for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
        expect(models.saves).toHaveLength(1);
        expect(models.drops).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
    it.effect("stops waiting for the old shape also when the caller leaves with the new copy", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, disk } = world;
        const first = `/m/${onshape.microversion}/`;
        onshape.before = (path) =>
          path.includes(first) && path.endsWith("/gltf") ? Effect.never : Effect.void;
        yield* mirror.importPartStudio({ threadId, url: URL }, forSend);
        onshape.edit([variable, sketch, extrude]);
        const syncing = yield* Effect.forkChild(world.sync());
        disk.before = (target) =>
          Effect.sync(() => {
            if (target.endsWith("local-copy.json")) syncing.interruptUnsafe();
          });
        expect(Exit.hasInterrupts(yield* Fiber.await(syncing))).toBe(true);
        expect((yield* world.draft).manifest?.source.microversionId).toBe(version(2));
        yield* statusUntil(world, false).pipe(Effect.timeout("5 seconds"));
      }).pipe(Effect.scoped),
    );
    it.effect("knows of a part that draws nothing that nothing is missing", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.refuses = new Set(["FINE"]);
        world.onshape.hasParts = false;
        yield* world.mirror.importPartStudio({ threadId, url: URL }, forSend);
        const copy = yield* statusUntil(world, false);
        expect(copy).toMatchObject({ faceMakersKnown: true, partsWithoutShape: 0 });
      }).pipe(Effect.scoped),
    );
    it.effect("asks again with the next sync for a shape that never followed", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, models } = world;
        const silent = new OnshapeUnavailableError({ maybeSent: true });
        onshape.fails = ({ path }) => (path.endsWith("/gltf") ? silent : null);
        yield* mirror.importPartStudio({ threadId, url: URL }, forSend);
        yield* statusUntil(world, false);
        expect(models.saves).toEqual([]);
        onshape.fails = () => null;
        yield* world.sync();
        expect(models.saves).toHaveLength(1);
      }).pipe(Effect.scoped),
    );

    it.effect("gives way to an import only when its features may go", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.startPart();
        const { revision } = yield* world.update((yield* world.draft).revision, {
          _tag: "add-feature",
          feature: added("first"),
          afterFeatureId: null,
        });
        expect(yield* Effect.flip(world.import())).toEqual(requestError("draft-has-edits"));
        expect(names((yield* world.draft).workingFeatures)).toEqual(["first"]);
        yield* world.import(revision);
        const draft = yield* world.draft;
        expect(draft.manifest?.name).toBe("Part Studio 1");
        expect(draft.revision).toBeGreaterThan(revision);
      }),
    );
  });

  describe("import", () => {
    it.effect("reads one state, keeps every field, and hands the shapes over", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();

        const draft = yield* world.draft;
        expect(draft.baseFeatures).toEqual(recordedFeatures.features);
        expect(draft.workingFeatures).toEqual(recordedFeatures.features);
        expect(draft.operations).toEqual([]);
        expect(draft.workingFilesProblem).toBeNull();
        expect(draft.variableTables[0]?.variables[0]?.expression).toBe("20 mm");
        expect(draft.manifest).toMatchObject({
          name: "Part Studio 1",
          accountId: ACCOUNT,
          apiVersion: "v17",
          isRolledToEnd: true,
          serializationVersion: recordedFeatures.serializationVersion,
          libraryVersion: recordedFeatures.libraryVersion,
          source: { workspaceId: WORKSPACE, microversionId: version(1) },
        });
        expect(draft.manifest?.featureStatuses[id("Origin")]).toBe("OK");

        const pin = `/partstudios/d/${DOCUMENT}/m/${version(1)}/e/${ELEMENT}`;
        expect(world.models.saves).toEqual([
          {
            threadId,
            microversionId: version(1),
            source: { _tag: "synced", base: { elementId: ELEMENT, microversionId: version(1) } },
            facesGlb: new TextEncoder().encode(`${pin}/gltf FINE`),
            edgesJson: new TextEncoder().encode(`${pin}/tessellatededges FINE`),
            partColors: new Map([["JHD", [1, 2, 3, 255]]]),
            solidParts: new Map([
              ["no color", true],
              ["surface", false],
              ["JHD", true],
            ]),
            faceFeatureIds: new Map(),
            isSamePart: false,
          },
        ]);
        expect(world.onshape.calls.every((call) => call.route === "read")).toBe(true);
        expect(world.onshape.calls.every((call) => call.accountId === ACCOUNT)).toBe(true);

        const file = yield* world.fs.readFileString(
          world.path.join(world.directory, "base", "features.json"),
        );
        expect(JSON.parse(file)).toEqual({ features: recordedFeatures.features });
        expect(yield* world.readWorking).toEqual({
          revision: draft.revision,
          features: recordedFeatures.features,
        });
        expect(world.directory.startsWith(world.stateRoot)).toBe(true);
      }),
    );

    it.effect("lists every feature that made a face, in build order", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const quote = added('F"]; evil(); ["');
        world.onshape.edit([...base, quote]);
        // Onshape sorts its answer by id, which is not build order.
        world.onshape.faces = {
          [fillet.featureId]: ["shared", "round"],
          ":solids": ["body"],
          [":body:" + extrude.featureId]: ["body"],
          [":body:" + fillet.featureId]: [],
          [extrude.featureId]: ["shared", "flat"],
        };
        yield* world.import();
        expect(world.models.saves[0]?.faceFeatureIds).toEqual(
          new Map([
            ["shared", [extrude.featureId, fillet.featureId]],
            ["flat", [extrude.featureId]],
            ["round", [fillet.featureId]],
          ]),
        );
        const makers = world.onshape.calls.filter(({ path }) => path.endsWith("/featurescript"));
        expect(makers).toHaveLength(1);
        const [call] = makers;
        const script = JSON.stringify(call !== undefined && "body" in call && call.body);
        expect(call?.path).toContain(`/m/${version(2)}/`);
        expect(script).toContain("EntityType.BODY");
        expect(script.indexOf("EntityType.FACE")).toBeLessThan(script.indexOf("qAllSolidBodies"));
        expect(script).toContain("try silent");
        expect(script).toContain("qAllSolidBodies()");
        expect(world.models.saves[0]?.bodyQueries).toEqual({
          solids: ["body"],
          createdBy: { [extrude.featureId]: ["body"], [fillet.featureId]: [] },
        });
        expect(script).toContain(extrude.featureId);
        expect(script).not.toContain(sketch.featureId);
        expect(script).not.toContain("evil");
      }),
    );

    it.effect("keeps face makers if the body answer is malformed", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.faces = {
          [extrude.featureId]: ["flat"],
          ":solids": ["one"],
          [":body:" + extrude.featureId]: ["one", "one"],
        };
        yield* world.import();
        expect(world.models.saves[0]?.faceFeatureIds).toEqual(
          new Map([["flat", [extrude.featureId]]]),
        );
        expect(world.models.saves[0]?.bodyQueries).toBeUndefined();
      }),
    );

    it.effect.each([
      new OnshapeBlockedError({ reason: "limited" }),
      new OnshapeBlockedError({ reason: "blocked" }),
      new OnshapeUnavailableError({ maybeSent: true }),
      null,
    ])("finishes without the makers of the faces when Onshape refuses them (%s)", (refusal) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const knows = world.mirror.status({ threadId }).pipe(
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status).copy?.faceMakersKnown),
        );
        const isScript = (path: string) => path.endsWith("/featurescript");
        world.onshape.fails = (call) => (isScript(call.path) ? refusal : null);
        if (refusal === null) world.onshape.status = (path) => (isScript(path) ? 400 : 200);
        yield* world.import();
        expect(yield* knows).toBe(false);
        expect(world.models.saves[0]?.faceFeatureIds).toEqual(new Map());
        const asked = () => world.onshape.calls.filter((call) => isScript(call.path)).length;
        expect(asked()).toBe(1);

        world.onshape.fails = () => null;
        world.onshape.status = () => 200;
        yield* world.sync();
        expect(asked()).toBe(1);
        world.onshape.edit(base);
        yield* world.sync();
        expect(asked()).toBe(2);
        if (refusal?._tag === "OnshapeUnavailableError") {
          const next = world.onshape.calls.filter((call) => isScript(call.path)).at(-1);
          expect(JSON.stringify(next)).toContain("EntityType.FACE");
          expect(JSON.stringify(next)).not.toContain("EntityType.BODY");
        }
        expect(yield* knows).toBe(true);
      }),
    );

    // Ways the shape can go wrong: a level that Onshape lacks is taken for an empty Part Studio; parts
    // without a shape are not told, or never asked for again; an empty one is told to lack parts; slow or
    // refused edges hold up the faces; edges of another level drift off them; a limit is passed over.
    const drawn = (world: { readonly models: Effect.Success<typeof makeModels> }) =>
      world.models.saves.map(({ facesGlb, edgesJson }) => [
        new TextDecoder().decode(facesGlb).split("/").at(-1),
        edgesJson && new TextDecoder().decode(edgesJson).split("/").at(-1),
      ]);
    const asked = (world: { readonly onshape: ReturnType<typeof makeOnshape> }, ending: string) =>
      world.onshape.calls.filter((call) => call.path.endsWith(ending)).map(detailOf);
    const partsWithoutShape = (world: { readonly mirror: CadMirror.CadMirror["Service"] }) =>
      world.mirror.status({ threadId }).pipe(
        Stream.runHead,
        Effect.map((status) => Option.getOrThrow(status).copy?.partsWithoutShape),
      );

    it.effect("draws the best level that Onshape has, and asks for the edges of no other", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        expect(drawn(world)).toEqual([["gltf FINE", "tessellatededges FINE"]]);
        expect(yield* partsWithoutShape(world)).toBe(0);
        world.onshape.edit(base);
        world.onshape.lacks = new Set(["FINE"]);
        yield* world.sync();
        expect(drawn(world)[1]).toEqual(["gltf 0.15 rad", null]);
        world.onshape.edit(base);
        world.onshape.lacks = new Set(["FINE", "0.15 rad", "MEDIUM"]);
        yield* world.sync();
        expect(drawn(world)[2]).toEqual(["gltf COARSE", null]);
        expect(new Set(asked(world, "/tessellatededges"))).toEqual(new Set(["FINE"]));
      }),
    );

    it.effect("draws faces that are too large lighter, and fails when all of them are", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const tooLarge = new OnshapeTooLargeError({ limitBytes: 1 });
        let heavy = ["FINE", "0.15 rad"];
        world.onshape.fails = (call) =>
          call.path.endsWith("/gltf") && heavy.includes(detailOf(call)) ? tooLarge : null;
        world.onshape.status = (path) => (path.startsWith("/parts/") ? 403 : 200);
        yield* world.import();
        expect(drawn(world)).toEqual([["gltf MEDIUM", null]]);
        expect(world.models.saves[0]).toMatchObject({
          partColors: new Map(),
          solidParts: new Map(),
        });
        heavy = [...heavy, "MEDIUM", "COARSE"];
        world.onshape.edit(base);
        expect(yield* Effect.flip(world.sync())).toEqual(tooLarge);
        expect(world.models.drops).toEqual([]);
        // Refused at one level, it can still be there at the next.
        heavy = ["FINE"];
        world.onshape.refuses = new Set(["0.15 rad"]);
        yield* world.sync();
        expect(drawn(world).at(-1)).toEqual(["gltf MEDIUM", null]);
        // The same when it takes too long there.
        const silent = new OnshapeUnavailableError({ maybeSent: true });
        world.onshape.edit(base);
        world.onshape.lacks = new Set(["FINE"]);
        world.onshape.fails = (call) => (detailOf(call) === "0.15 rad" ? silent : null);
        yield* world.sync();
        expect(drawn(world).at(-1)).toEqual(["gltf MEDIUM", null]);
        expect(world.models.saves).toHaveLength(3);
        world.onshape.lacks = new Set(["FINE", "MEDIUM", "COARSE"]);
        world.onshape.edit(base);
        expect(yield* Effect.flip(world.sync())).toEqual(silent);
      }),
    );

    it.effect.each([
      ["never come", null],
      ["are too large", new OnshapeTooLargeError({ limitBytes: 1 })],
      ["fail", new OnshapeUnavailableError({ maybeSent: true })],
    ] as const)("shows the faces when the edges %s", ([, refusal]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const isEdges = (path: string) => path.endsWith("/tessellatededges");
        world.onshape.fails = ({ path }) => (isEdges(path) ? refusal : null);
        const reached = yield* Deferred.make<void>();
        world.onshape.before = (path) => {
          if (path.endsWith("/gltf")) return Deferred.succeed(reached, undefined);
          return isEdges(path) && refusal === null ? Effect.never : Effect.void;
        };
        const importing = yield* Effect.forkChild(world.import());
        yield* Deferred.await(reached);
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(importing);
        expect(drawn(world)).toEqual([["gltf FINE", null]]);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("leaves time for the next level when Onshape hangs on one", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.lacks = new Set(["FINE"]);
        const reached = yield* Deferred.make<void>();
        let calls = 0;
        let cancelled = false;
        let racing = false;
        world.onshape.before = (path) => {
          if (!path.endsWith("/gltf")) return Effect.void;
          calls += 1;
          if (calls === 3) racing = !cancelled;
          if (calls !== 2) return Effect.void;
          return Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cancelled = true;
              }),
            ),
          );
        };
        const importing = yield* Effect.forkChild(world.import());
        yield* Deferred.await(reached);
        // A branch's shape has two minutes in all.
        yield* TestClock.adjust("61 seconds");
        yield* Fiber.join(importing);
        // The original can still win until the fallback has answered.
        expect(racing).toBe(true);
        expect(cancelled).toBe(true);
        expect(asked(world, "/gltf")).toEqual(["FINE", "0.15 rad", "MEDIUM"]);
        expect(drawn(world)).toEqual([["gltf MEDIUM", null]]);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("keeps the old copy when Onshape limits the edges", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        world.onshape.edit([variable]);
        const limited = new OnshapeBlockedError({ reason: "limited" });
        world.onshape.fails = ({ path }) => (path.endsWith("/tessellatededges") ? limited : null);
        expect(yield* Effect.flip(world.sync())).toEqual(limited);
        expect(world.models.saves).toHaveLength(1);
      }),
    );

    it.effect.each([
      ["no level", 200, new Set(["FINE", "0.15 rad", "MEDIUM", "COARSE"])],
      ["nothing", 400, new Set<string>()],
    ] as const)("tells how many parts have no shape, and asks again (%s)", ([, status, lacks]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.lacks = lacks;
        world.onshape.status = (path) => (path.endsWith("/gltf") ? status : 200);
        yield* world.import();
        expect((yield* world.draft).baseFeatures).toHaveLength(base.length);
        // Also the one of an unknown kind, but not the curve.
        expect(yield* partsWithoutShape(world)).toBe(4);
        // Nothing changed in Onshape, and by now it can draw them.
        world.onshape.lacks = new Set();
        world.onshape.status = () => 200;
        yield* world.sync();
        expect(drawn(world)).toEqual([["gltf FINE", "tessellatededges FINE"]]);
        expect(yield* partsWithoutShape(world)).toBe(0);
        const reads = asked(world, "/gltf").length;
        yield* world.sync();
        expect(asked(world, "/gltf")).toHaveLength(reads);
      }),
    );

    it.effect("asks again after Onshape refused both the shape and the list of parts", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.status = (path) =>
          path.endsWith("/gltf") ? 400 : path.startsWith("/parts/") ? 403 : 200;
        yield* world.import();
        expect(world.models.saves).toEqual([]);
        world.onshape.status = () => 200;
        yield* world.sync();
        expect(drawn(world)).toEqual([["gltf FINE", "tessellatededges FINE"]]);
      }),
    );

    it.effect("fails when Onshape gives no shape and does not say whether there are parts", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const silent = new OnshapeUnavailableError({ maybeSent: true });
        world.onshape.status = (path) => (path.endsWith("/gltf") ? 400 : 200);
        world.onshape.fails = ({ path }) => (path.startsWith("/parts/") ? silent : null);
        expect(yield* Effect.flip(world.import())).toEqual(silent);
        expect(world.models.drops).toEqual([]);
      }),
    );

    it.effect("starts over when main changes between two reads", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        let reads = 0;
        world.onshape.after = (path) => {
          // The variables just read are from before this edit.
          if (path.endsWith("/variables") && reads++ === 0) world.onshape.edit([variable, sketch]);
          // A pinned read must not follow this one.
          if (path.endsWith("/elements")) world.onshape.edit([variable]);
        };
        yield* world.import();
        const draft = yield* world.draft;
        expect(draft.manifest?.source.microversionId).toBe(version(2));
        expect(draft.baseFeatures).toEqual([variable, sketch]);
        expect(draft.variableTables[0]?.variables[0]?.value).toBe(version(2));
        expect(world.models.saves[0]?.microversionId).toBe(version(2));
        expect(reads).toBe(2);
      }),
    );

    // Ways this can go wrong: an empty Part Studio cannot be opened at all; the link is blamed; the
    // model of an earlier state stays on screen; a timeout is taken for "nothing to draw".
    it.effect("opens a new Part Studio without asking for a model, and shows no old one", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        world.onshape.edit([]);
        world.onshape.calls.length = 0;
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.baseFeatures).toEqual([]);
        expect(world.models.saves).toHaveLength(1);
        expect(world.models.drops).toEqual([threadId]);
        const asked = world.onshape.calls.map(({ path }) => path).join();
        expect(asked).not.toMatch(/gltf|tessellatededges|featurescript/);

        yield* world.update(draft.revision, {
          _tag: "add-feature",
          feature: added("first"),
          afterFeatureId: null,
        });
        expect(names((yield* world.draft).workingFeatures)).toEqual(["first"]);
      }),
    );

    it.effect.each([
      ["refused with 400", 400],
      ["refused with 404", 404],
      ["empty", 200],
    ] as const)("opens a Part Studio that Onshape has no model of (%s)", ([, status]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.status = (path) => (path.endsWith("/gltf") ? status : 200);
        world.onshape.emptyShapes = true;
        world.onshape.hasParts = false;
        yield* world.import();
        expect((yield* world.draft).baseFeatures).toHaveLength(base.length);
        expect(world.models.saves).toEqual([]);
        expect(world.models.drops).toEqual([threadId]);
        expect(yield* partsWithoutShape(world)).toBe(0);
        // Known to be empty, it is not asked for again.
        yield* world.sync();
        expect(asked(world, "/gltf")).toHaveLength(1);
      }),
    );

    it.effect("keeps the old copy, and does not blame the link, when the model times out", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        world.onshape.edit([...base, added("new")]);
        world.onshape.status = (path) => (path.endsWith("/gltf") ? 499 : 200);
        const failure = yield* Effect.flip(world.sync());
        expect(failure).toEqual(new OnshapeUnavailableError({ maybeSent: true, answer: "failed" }));
        expect((yield* world.draft).baseFeatures).toHaveLength(base.length);
        expect(world.models.drops).toEqual([]);
      }),
    );

    it.effect("gives up when main never stops changing", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.before = (path) =>
          Effect.sync(() => {
            if (path.endsWith("/variables")) world.onshape.edit(base);
          });
        expect(yield* Effect.flip(world.import())).toEqual(requestError("main-keeps-changing"));
        expect(yield* Effect.flip(world.draft)).toEqual(requestError("no-local-copy"));
      }),
    );

    it.effect("refuses anything that is not a Part Studio in a workspace", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        for (const url of [
          "not a link",
          `http://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${ELEMENT}`,
          `https://cad.onshape.com.example.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${ELEMENT}`,
          `https://cad.onshape.com/documents/${DOCUMENT}/v/${WORKSPACE}/e/${ELEMENT}`,
          `https://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}`,
        ]) {
          const failure = yield* Effect.flip(world.mirror.importPartStudio({ threadId, url }));
          expect(failure, url).toEqual(requestError("not-a-part-studio"));
        }
        expect(world.onshape.calls).toEqual([]);

        world.onshape.elementType = "ASSEMBLY";
        expect(yield* Effect.flip(world.import())).toEqual(requestError("not-a-part-studio"));
        world.onshape.elementType = "PARTSTUDIO";
        world.onshape.status = () => 404;
        expect(yield* Effect.flip(world.import())).toEqual(requestError("not-a-part-studio"));
        expect(yield* Effect.flip(world.draft)).toEqual(requestError("no-local-copy"));
      }),
    );

    it.effect("keeps the old copy when signed out or when a read is refused", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.signedIn = false;
        expect(yield* Effect.flip(world.import())).toEqual(new OnshapeSignedOutError());
        world.onshape.signedIn = true;
        yield* world.import();
        const before = yield* world.draft;
        world.onshape.edit([variable]);
        world.onshape.status = (path) => (path.endsWith("/gltf") ? 500 : 200);
        expect((yield* Effect.flip(world.sync()))._tag).toBe("OnshapeUnavailableError");
        expect(yield* world.draft).toEqual(before);
        expect(world.models.saves).toHaveLength(1);
      }),
    );
  });

  // A merge refresh can lose a later edit (including one made during the read), replay
  // a sent add, forget an undo back to the old value, or carry another draft onto main.
  // A broken working file and a moved main must still stop it, even after a lost reply.
  describe("edits after Send", () => {
    const refresh = (
      world: Effect.Success<typeof makeWorld>,
      click: CadDraft,
      featureIds = {},
      others: CadDraft[] = [],
      merged?: import("./afterSend.ts").Sent["merged"],
      readBackSizesAt?: import("./afterSend.ts").CheckedMerge["microversionId"],
      sizeFeatures?: import("./afterSend.ts").Sent["sizeFeatures"],
    ) => {
      const { source, accountId, apiVersion } = click.manifest!;
      return world.mirror.sync({
        threadId,
        discardRevision: click.revision,
        expectedMicroversionId: world.onshape.microversion,
        sent: {
          ...(merged && { merged }),
          ...(readBackSizesAt && { readBackSizesAt }),
          ...(sizeFeatures && { sizeFeatures }),
          plan: {
            source,
            draftRevision: click.revision,
            operations: click.operations,
            variableChanges: click.variableChanges,
            partLooks: click.partLooks ?? [],
          },
          siblings: others.map((tab) => ({
            plan: {
              source: tab.manifest!.source,
              draftRevision: click.revision,
              operations: tab.operations,
              partLooks: tab.partLooks ?? [],
            },
            featureIds: {},
            workingFeatures: tab.workingFeatures,
            historySince: tab.placementSince ?? tab.historySince,
          })),
          workingFeatures: click.workingFeatures,
          historySince: click.placementSince ?? click.historySince,
          featureIds,
          accountId,
          apiVersion,
        },
      });
    };

    it.effect("refuses to restore an answer across Send even with the new revision", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const first = yield* world.import();
        world.request.now = MessageId.make("build");
        const answer = yield* addFeature(world.mirror, "One");
        expect(answer.restore).toBe(first);
        const click = yield* world.draft;
        world.onshape.edit(click.workingFeatures);
        yield* refresh(world, click);
        const after = yield* world.draft;
        expect(
          yield* Effect.flip(
            world.mirror.updateDraft(
              { threadId, revision: after.revision, operations: [] },
              "agent",
              { restoreAnswer: first },
            ),
          ),
        ).toEqual(requestError("unknown-version"));
        expect(yield* world.draft).toEqual(after);
      }),
    );

    it.effect.each(["append", "edit prefix", "after transform"] as const)(
      "preserves only the drawing before a checked body suffix (%s)",
      (mode) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          if (mode === "after transform")
            world.onshape.edit([
              ...base.slice(0, -1),
              { ...added("earlier"), featureType: "transform" },
            ]);
          const revision = yield* world.import();
          const previous = yield* world.draft;
          const last = previous.baseFeatures.at(-1)!;
          const feature = { ...added("shift"), featureType: "transform" };
          yield* world.mirror.updateDraft(
            {
              threadId,
              revision,
              operations: [
                ...(mode === "edit prefix"
                  ? [{ _tag: "update-feature" as const, feature: { ...last, name: "New name" } }]
                  : []),
                { _tag: "add-feature", feature, afterFeatureId: last.featureId },
              ],
            },
            "agent",
          );
          const click = yield* world.draft;
          world.onshape.edit(click.workingFeatures);
          const { source, syncedAt, featureStatuses } = click.manifest!;
          yield* refresh(world, click, {}, [], {
            batchId: CadBatchId.make("sent"),
            mainAt: syncedAt,
            microversionId: world.onshape.microversion,
            modelId: "checked",
            variableStudios: [],
            tabs: [
              {
                elementId: source.elementId,
                features: click.workingFeatures,
                featureStatuses,
                serializationVersion: "1.2.27",
                libraryVersion: 3200,
              },
            ],
          });
          const next = yield* world.draft;
          if (mode === "edit prefix") expect(world.models.hooks.retain).toBeUndefined();
          else
            expect(world.models.hooks.retain).toMatchObject({
              prefixLength: previous.baseFeatures.length,
              source: next.manifest!.source,
              accountId: previous.manifest!.accountId,
            });
        }),
    );
    it.effect("rebases Undo on the pinned size list before the drawing arrives", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape } = world;
        onshape.table = SIZES;
        yield* world.setValues(yield* world.import(), change("width", "60 mm"));
        const click = yield* world.draft;
        onshape.editTable([row("width", "60 mm"), ...SIZES.slice(1)]);
        const merged = onshape.microversion;
        const drawing = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        onshape.calls.length = 0;
        onshape.before = (path) =>
          path.endsWith("/gltf")
            ? Deferred.succeed(drawing, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void;
        const { serializationVersion, featureStatuses } = click.manifest!;
        const list = Effect.succeed({
          features: click.baseFeatures,
          featureStatuses,
          serializationVersion,
          libraryVersion: 3201,
          apiVersion: "v17" as const,
          isRolledToEnd: true as const,
        });
        yield* world.setValues(click.revision, change("width", "40 mm"));
        const old = yield* world.draft;
        expect(old.variableChanges).toEqual([]);
        const sync = yield* Effect.forkChild(
          refresh(world, click, {}, [], undefined, merged, list),
        );
        yield* Deferred.await(drawing).pipe(Effect.timeout("3 seconds"));
        const next = yield* world.draft;
        expect(next.manifest?.source.microversionId).toBe(merged);
        expect(next.manifest?.libraryVersion).toBe(3201);
        expect(next.variableStudios[0]?.variables[0]?.expression).toBe("60 mm");
        expect(next.variableChanges).toEqual([change("width", "40 mm")]);
        expect(onshape.calls.filter(({ path }) => path.endsWith("/features"))).toHaveLength(0);
        expect(world.mirror.sizesBeforeSend(threadId, next.revision)?.before).toBeNull();
        expect(yield* Effect.flip(world.setValues(old.revision, change("width", "75 mm")))).toEqual(
          requestError("draft-changed"),
        );
        yield* world.setValues(next.revision, change("width", "48 mm"));
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(sync);
        const shape = yield* world.mirror.resumeShape({
          threadId,
          source: next.manifest!.source,
          accountId: ACCOUNT,
        });
        if (shape) yield* Fiber.join(shape);
        expect((yield* world.draft).variableChanges).toEqual([change("width", "48 mm")]);
        expect(onshape.calls.filter(({ path }) => path.endsWith("/gltf"))).toHaveLength(1);
      }),
    );

    // Going back to the old value leaves no rows until the new base arrives.
    // Losing the old picture flashes the sent size. A readback for another
    // version must not retain it, and a picture must never permit a stale write.
    it.effect.each(["Undo", "typed", "other receipt"] as const)(
      "retains only the picture of the restored size after fast Send (%s)",
      (action) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          yield* world.setValues(yield* world.import(), change("width", "60 mm"));
          const click = yield* world.draft;
          world.onshape.editTable([row("width", "60 mm"), ...SIZES.slice(1)]);
          if (action === "Undo") {
            const old = yield* world.version((yield* world.history)[0]!.undoTo!);
            yield* world.mirror.updateDraft(
              {
                threadId,
                revision: click.revision,
                operations: [],
                variableChanges: old.variableChanges,
              },
              "user",
            );
          } else yield* world.setValues(click.revision, change("width", "40 mm"));
          const restored = yield* world.draft;
          expect(restored.variableChanges).toEqual([]);
          yield* refresh(
            world,
            click,
            {},
            [],
            undefined,
            action === "other receipt"
              ? click.manifest!.source.microversionId
              : world.onshape.microversion,
          );
          const next = yield* world.draft;
          expect(next.variableChanges).toEqual([change("width", "40 mm")]);
          const picture = world.mirror.sizesBeforeSend(threadId, next.revision);
          if (action === "other receipt") expect(picture).toBeUndefined();
          else
            expect(picture).toMatchObject({
              drawingTarget: next.manifest!.source,
              before: null,
              originals: [],
            });
          expect(
            yield* Effect.flip(world.setValues(restored.revision, change("width", "75 mm"))),
          ).toEqual(requestError("draft-changed"));
        }),
    );

    const checkedWidth = (world: Effect.Success<typeof makeWorld>, click: CadDraft) => {
      const { source, featureStatuses, syncedAt } = click.manifest!;
      const rows = [row("width", "60 mm"), ...SIZES.slice(1)];
      world.onshape.editTable(rows);
      const microversionId = world.onshape.microversion;
      return refresh(world, click, {}, [], {
        batchId: CadBatchId.make("sent"),
        mainAt: syncedAt,
        microversionId,
        modelId: "checked",
        variableStudios: [{ ...click.variableStudios[0]!, variables: rows }],
        tabs: [
          {
            elementId: source.elementId,
            features: click.baseFeatures,
            featureStatuses,
            serializationVersion: "1.2.27",
            libraryVersion: 3200,
          },
        ],
      });
    };

    // An edit after the click is carried to the new base. A write waiting for
    // that save must still apply to what was on screen, but cannot step over a
    // subsequent edit, even to discard the draft or to restore the sent value.
    it.effect.each([
      "undo",
      "type",
      "agent",
      "agent height",
      "discard",
      "conflict",
      "stale discard",
      "changed main",
      "old click",
    ] as const)("writes while a later size is carried to main (%s)", (action) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        yield* world.setValues(yield* world.import(), change("width", "60 mm"));
        const click = yield* world.draft;
        const { revision } = yield* world.setValues(click.revision, change("width", "48 mm"));
        const saving = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        world.models.hooks.afterAdopt = Deferred.succeed(saving, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const merge = yield* Effect.forkChild(checkedWidth(world, click));
        yield* Deferred.await(saving);
        const write =
          action === "discard" || action === "stale discard" || action === "changed main"
            ? world.sync(revision)
            : world.mirror
                .updateDraft(
                  {
                    threadId,
                    revision,
                    operations: [],
                    ...(action === "undo" && { partLooks: [] }),
                    variableChanges:
                      action === "undo"
                        ? click.variableChanges
                        : action === "agent height"
                          ? [change("height", "25 mm")]
                          : [change("width", "42 mm")],
                  },
                  action.startsWith("agent") ? "agent" : "user",
                )
                .pipe(Effect.asVoid);
        if (action === "old click" || action === "changed main") {
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(merge);
          if (action === "changed main") {
            world.onshape.editTable(SIZES);
            expect(yield* Effect.flip(write)).toEqual(requestError("draft-changed"));
          } else {
            expect(
              yield* Effect.flip(world.setValues(click.revision, change("width", "75 mm"))),
            ).toEqual(requestError("draft-changed"));
          }
          expect((yield* world.draft).variableChanges).toEqual([change("width", "48 mm")]);
          return;
        }
        if (action === "conflict" || action === "stale discard") {
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(merge);
          yield* world.setValues((yield* world.draft).revision, change("width", "75 mm"));
          expect(yield* Effect.flip(write)).toEqual(requestError("draft-changed"));
          expect((yield* world.draft).variableChanges).toEqual([change("width", "75 mm")]);
          return;
        }
        const waiting = yield* Effect.forkChild(write);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(merge);
        yield* Fiber.join(waiting);
        const next = yield* world.draft;
        expect(next.variableStudios[0]?.variables[0]?.expression).toBe("60 mm");
        expect(next.variableChanges).toEqual(
          action === "discard" || action === "undo"
            ? []
            : action === "agent height"
              ? [change("width", "48 mm"), change("height", "25 mm")]
              : [change("width", "42 mm")],
        );
        expect(yield* Effect.flip(write)).toEqual(requestError("draft-changed"));
      }),
    );

    // Enter can reach the copy lock before the merge, while it is saving, or
    // after it published the new base but before the panel heard about it.
    it.effect.each([0, 200, 500, 2000, "undo", "conflict", "other size"] as const)(
      "keeps a shared size entered across our own merge (%s)",
      (delay) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          yield* world.setValues(yield* world.import(), change("width", "60 mm"));
          const click = yield* world.draft;
          const takeover = checkedWidth(world, click);
          const restore = world.setValues(click.revision, change("width", "40 mm"));
          if (delay === 0) {
            yield* restore;
            yield* takeover;
          } else if (delay === 200) {
            const saving = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            world.models.hooks.afterAdopt = Deferred.succeed(saving, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
            const merge = yield* Effect.forkChild(takeover);
            yield* Deferred.await(saving);
            yield* TestClock.adjust(delay);
            const typing = yield* Effect.forkChild(restore);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(merge);
            yield* Fiber.join(typing);
          } else {
            yield* takeover;
            const main = yield* world.draft;
            if (delay === "conflict") {
              yield* world.setValues(main.revision, change("width", "75 mm"));
              expect(yield* Effect.flip(restore)).toEqual(requestError("draft-changed"));
              expect((yield* world.draft).variableChanges).toEqual([change("width", "75 mm")]);
              return;
            }
            expect(
              yield* Effect.flip(world.update(click.revision, update(renamed(fillet, "stale")))),
            ).toEqual(requestError("draft-changed"));
            if (delay === "other size") {
              yield* world.setValues(main.revision, change("height", "25 mm"));
              yield* restore;
              expect((yield* world.draft).variableChanges).toEqual([
                change("width", "40 mm"),
                change("height", "25 mm"),
              ]);
              return;
            }
            if (delay === "undo")
              yield* world.mirror.updateDraft(
                {
                  threadId,
                  revision: click.revision,
                  operations: [],
                  variableChanges: [],
                  partLooks: [],
                },
                "user",
              );
            else {
              yield* TestClock.adjust(delay);
              yield* restore;
            }
          }
          const next = yield* world.draft;
          expect(next.variableStudios[0]?.variables[0]?.expression).toBe("60 mm");
          expect(next.variableChanges).toEqual([change("width", "40 mm")]);
          if (delay === 0) {
            // The new size was already saved before the receipt. Only the
            // newer field can cross the merge, and the drawing keeps its base.
            expect(world.mirror.sizesBeforeSend(threadId, next.revision)).toMatchObject({
              base: click.manifest!.source,
              drawingTarget: next.manifest!.source,
              before: click.revision + 1,
              carried: true,
            });
          }
          expect(yield* Effect.flip(restore)).toEqual(requestError("draft-changed"));
          const history = yield* world.history;
          const last = history[0];
          const first = history.at(-1);
          expect(last?.undoTo).toBe(first!.revision);
          expect((yield* world.version(first!.revision)).variableChanges).toEqual([]);
          expect(first?.undoTo).toBeNull();
        }).pipe(Effect.provide(TestClock.layer())),
    );

    // The open field can send 42 from the pre-receipt revision. Consuming
    // that permission must neither lose the drawing nor allow a second stale edit.
    it.effect("keeps the checked drawing for 42 then 36 immediately after Send", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = [row("width", "36 in"), ...SIZES.slice(1)];
        yield* world.setValues(yield* world.import(), change("width", "60 in"));
        const click = yield* world.draft;
        const { source, syncedAt, featureStatuses } = click.manifest!;
        const rows = [row("width", "60 in"), ...SIZES.slice(1)];
        world.onshape.editTable(rows);
        const mesh = yield* Deferred.make<string | null>();
        yield* refresh(world, click, {}, [], {
          batchId: CadBatchId.make("sent"),
          mainAt: syncedAt,
          microversionId: world.onshape.microversion,
          takeModel: () => ({ ready: Deferred.await(mesh), release: Effect.void }),
          variableStudios: [{ ...click.variableStudios[0]!, variables: rows }],
          tabs: [
            {
              elementId: source.elementId,
              features: click.baseFeatures,
              featureStatuses,
              serializationVersion: "1.2.27",
              libraryVersion: 3200,
            },
          ],
        });
        const receipt = yield* world.draft;
        const retained = (revision: number) => world.mirror.sizesBeforeSend(threadId, revision);
        const target = receipt.manifest!.source;
        expect(retained(receipt.revision)).toMatchObject({ base: source, drawingTarget: target });
        const first = yield* world.setValues(click.revision, change("width", "42 in"));
        expect(retained(first.revision)).toMatchObject({ base: source, drawingTarget: target });
        const stale = world.setValues(click.revision, change("height", "24 mm"));
        expect(yield* Effect.flip(stale)).toEqual(requestError("draft-changed"));
        const last = yield* world.setValues(first.revision, change("width", "36 in"));
        expect(retained(last.revision)).toMatchObject({ base: source, drawingTarget: target });
        expect((yield* world.draft).variableChanges).toEqual([change("width", "36 in")]);
        yield* Deferred.succeed(mesh, "checked");
      }),
    );

    // A late mesh must not delay a return to the old value, overwrite a
    // newer copy, or force a second read unless the first one failed.
    it.effect.each(["ready", "missing", "superseded"] as const)(
      "saves the next edit while the checked mesh is pending (%s)",
      (end) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          yield* world.setValues(yield* world.import(), change("width", "60 mm"));
          const click = yield* world.draft;
          const { source, syncedAt, featureStatuses } = click.manifest!;
          const rows = [row("width", "60 mm"), ...SIZES.slice(1)];
          world.onshape.editTable(rows);
          const microversionId = world.onshape.microversion;
          const mesh = yield* Deferred.make<string | null>();
          const dropped = yield* Deferred.make<void>();
          world.onshape.calls.length = 0;
          yield* refresh(world, click, {}, [], {
            batchId: CadBatchId.make("sent"),
            mainAt: syncedAt,
            microversionId,
            takeModel: () => ({
              ready: Deferred.await(mesh),
              release: Deferred.succeed(dropped, undefined).pipe(Effect.asVoid),
            }),
            variableStudios: [{ ...click.variableStudios[0]!, variables: rows }],
            tabs: [
              {
                elementId: source.elementId,
                features: click.baseFeatures,
                featureStatuses,
                serializationVersion: "1.2.27",
                libraryVersion: 3200,
              },
            ],
          });
          yield* world.setValues(click.revision, change("width", "40 mm"));
          const next = yield* world.draft;
          expect(next.manifest?.source.microversionId).toBe(microversionId);
          expect(next.variableStudios[0]?.variables[0]?.expression).toBe("60 mm");
          expect(next.variableChanges).toEqual([change("width", "40 mm")]);
          expect(world.onshape.calls).toEqual([]);
          expect(yield* Deferred.isDone(dropped)).toBe(false);
          if (end === "superseded") {
            world.onshape.edit([variable, renamed(sketch, "Outside"), extrude, fillet]);
            yield* world.mirror.sync({ threadId, keep: { revision: next.revision } });
            yield* Deferred.await(dropped);
          }
          yield* Deferred.succeed(mesh, end === "missing" ? null : "checked");
          yield* Deferred.await(dropped);
          yield* world.mirror.status({ threadId }).pipe(
            Stream.filter(({ syncing }) => !syncing),
            Stream.runHead,
          );
          expect(world.models.stored.base?.microversionId).toBe(world.onshape.microversion);
          expect((yield* world.draft).variableChanges).toEqual(next.variableChanges);
          expect(world.onshape.calls.filter(({ path }) => path.endsWith("/gltf"))).toHaveLength(
            end === "ready" ? 0 : 1,
          );
        }),
    );

    // Restart has no panel download to join. Only the missing shape of the
    // exact copy can resume, without touching the next edit or its history.
    it.effect("resumes just the missing shape of a merged copy after a later edit", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        yield* world.setValues(yield* world.import(), change("width", "42 mm"));
        const draft = yield* world.draft;
        const { source, accountId } = draft.manifest!;
        const input = { threadId, source, accountId };
        world.onshape.calls.length = 0;
        expect(yield* world.mirror.resumeShape(input)).toBeNull();
        world.models.stored.partsWithoutShape = null;
        expect(
          yield* world.mirror.resumeShape({
            ...input,
            source: { ...source, microversionId: version(999) },
          }),
        ).toBeNull();
        expect(world.onshape.calls).toEqual([]);
        const read = yield* world.mirror.resumeShape(input);
        expect(read).not.toBeNull();
        yield* Fiber.join(read!);
        expect(world.onshape.calls.filter(({ path }) => path.endsWith("/gltf"))).toHaveLength(1);
        expect(world.models.stored.partsWithoutShape).toBe(0);
        expect(yield* world.draft).toEqual(draft);
      }),
    );

    // A second download can hide a slow merge. Stale rows, a lost edit,
    // or retaining a version through a foreign change are worse.
    it.effect("adopts checked data and notices an edit on the next Sync", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        yield* world.setValues(yield* world.import(), change("width", "60 mm"));
        const click = yield* world.draft;
        const later = renamed(fillet, "After Send");
        yield* world.update(click.revision, update(later));
        const rows = [
          row("width", "60 mm", "0.06 meter"),
          SIZES[1]!,
          row("half", "#width / 2", "0.03 meter"),
        ];
        world.onshape.editTable(rows);
        const { source, featureStatuses } = click.manifest!;
        const microversionId = world.onshape.microversion;
        world.onshape.calls.length = 0;
        const resume = yield* Deferred.make<void>();
        world.onshape.faces = { [extrude.featureId]: ["flat"] };
        world.onshape.before = (path) =>
          path.endsWith("/featurescript") ? Deferred.await(resume) : Effect.void;
        yield* refresh(world, click, {}, [], {
          batchId: CadBatchId.make("sent"),
          mainAt: click.manifest!.syncedAt,
          microversionId,
          modelId: "checked",
          variableStudios: [{ ...click.variableStudios[0]!, variables: rows }],
          tabs: [
            {
              elementId: source.elementId,
              features: click.baseFeatures,
              featureStatuses,
              serializationVersion: "1.2.27",
              libraryVersion: 3200,
            },
          ],
        });
        // A slow ownership query must not hold the copy or download geometry.
        expect(world.models.stored.makers).toBeUndefined();
        yield* Deferred.succeed(resume, undefined);
        yield* world.mirror.status({ threadId }).pipe(
          Stream.filter(({ copy }) => copy?.faceMakersKnown === true),
          Stream.runHead,
        );
        expect(world.models.stored.makers).toEqual(new Map([["flat", [extrude.featureId]]]));
        expect(world.onshape.calls.map(({ path }) => path.split("/").at(-1))).toEqual([
          "featurescript",
        ]);
        const next = yield* world.draft;
        expect(next.manifest?.source.microversionId).toBe(microversionId);
        expect(next.manifest?.libraryVersion).toBe(3200);
        expect(next.variableStudios[0]?.variables).toEqual(rows);
        expect(next.variableTables[0]?.variables[2]?.value).toBe("0.03 meter");
        expect(next.variableChanges).toEqual([]);
        expect(next.workingFeatures[3]).toEqual(later);
        expect(world.models.stored.base?.microversionId).toBe(microversionId);
        world.onshape.edit([variable, renamed(sketch, "Outside"), extrude, fillet]);
        yield* world.mirror.sync({ threadId, keep: { revision: next.revision } });
        const fresh = yield* world.draft;
        expect(fresh.workingFeatures[3]).toEqual(later);
        expect(fresh.baseFeatures[1]?.name).toBe("Outside");
        expect(fresh.manifest?.source.microversionId).toBe(world.onshape.microversion);
      }),
    );

    it.effect(
      "keeps sketch references across a checked size-only Send without another download",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const { onshape, mirror, fs } = world;
          onshape.edit([wordless("Pin")]);
          onshape.table = SIZES;
          yield* world.setValues(yield* world.import(), change("width", "60 mm"));
          const first = yield* mirror.sketchText({ threadId });
          const text = yield* fs.readFileString(first!);
          yield* checkedWidth(world, yield* world.draft);
          const next = yield* mirror.sketchText({ threadId });
          assert.notStrictEqual(next, first);
          assert.strictEqual(yield* fs.readFileString(next!), text);
          expect(onshape.calls.filter(isTextRead)).toHaveLength(1);
        }),
    );

    it.effect("keeps the text of an unchanged sketch but reads it again after a Send", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror, fs } = world;
        onshape.tabVersion = version(10);
        onshape.edit([wordless("Pin")]);
        yield* world.import();
        const text = () =>
          mirror.sketchText({ threadId }).pipe(Effect.flatMap((path) => fs.readFileString(path!)));
        const first = yield* text();
        onshape.edit([wordless("Pin")]);
        yield* world.sync();
        expect(yield* text()).toBe(first);
        expect(onshape.calls.filter(isTextRead)).toHaveLength(1);
        const next = wordless("Pin", "JFC");
        yield* world.update((yield* world.draft).revision, update(next));
        const click = yield* world.draft;
        onshape.edit([next]);
        yield* refresh(world, click, {}, [], {
          batchId: CadBatchId.make("sent"),
          mainAt: click.manifest!.syncedAt,
          microversionId: onshape.microversion,
          modelId: "checked",
          variableStudios: [],
          tabs: [
            {
              elementId: click.manifest!.source.elementId,
              features: [next],
              featureStatuses: click.manifest!.featureStatuses,
              serializationVersion: "1.2.27",
              libraryVersion: 3200,
            },
          ],
        });
        expect(yield* text()).toContain(onshape.microversion);
        expect(onshape.calls.filter(isTextRead)).toHaveLength(2);
      }),
    );

    // The merge receipt gives the document version, not the studio version.
    // Reading today's tab twice would silently hide an edit to the sent part.
    it.effect.each(["same", "changed", "missing", "refused", "derived", "moves again"] as const)(
      "first Sync after Send compares the saved tab with Main (%s)",
      (kind) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const { onshape } = world;
          const part =
            kind === "derived" ? { ...added("Body"), featureType: "importDerived" } : added("Body");
          onshape.edit([part]);
          const sent = renamed(part, "Sent");
          yield* world.update(yield* world.import(), update(sent));
          const click = yield* world.draft;
          onshape.edit([sent]);
          const saved = onshape.microversion;
          yield* refresh(world, click, {}, [], {
            batchId: CadBatchId.make("sent"),
            mainAt: click.manifest!.syncedAt,
            microversionId: saved,
            modelId: "checked",
            variableStudios: [],
            tabs: [
              {
                elementId: click.manifest!.source.elementId,
                features: [sent],
                featureStatuses: click.manifest!.featureStatuses,
                serializationVersion: "1.2.27",
                libraryVersion: 3200,
              },
            ],
          });
          yield* world.mirror.status({ threadId }).pipe(
            Stream.filter(({ copy }) => copy?.faceMakersKnown === true),
            Stream.runHead,
          );
          expect((yield* world.draft).manifest?.tabVersion).toBeUndefined();
          yield* world.restart;
          const changed = renamed(sent, "External");
          onshape.edit([kind === "same" ? sent : changed]);
          const now = onshape.microversion;
          if (kind !== "missing") onshape.versionsAt.set(saved, version(10));
          onshape.versionsAt.set(
            now,
            kind === "changed" || kind === "moves again" ? version(11) : version(10),
          );
          if (kind === "refused")
            onshape.status = (path) => (path.endsWith(`/m/${saved}/elements`) ? 404 : 200);
          if (kind === "moves again") {
            onshape.after = (path) => {
              if (path.endsWith("/variables") && onshape.microversion === now) {
                onshape.edit([renamed(sent, "Newer")]);
                onshape.versionsAt.set(onshape.microversion, version(12));
              }
            };
          }
          onshape.calls.length = 0;
          yield* world.sync();
          const draft = yield* world.draft;
          const paths = onshape.calls.map(({ path }) => path);
          expect(draft.baseFeatures[0]?.name).toBe(
            kind === "same" ? "Sent" : kind === "moves again" ? "Newer" : "External",
          );
          expect(draft.manifest?.tabVersion).toBe(onshape.versionsAt.get(onshape.microversion));
          expect(world.models.stored.base?.microversionId).toBe(onshape.microversion);
          expect(
            paths.filter((path) => path.endsWith(`/m/${onshape.microversion}/elements`)),
          ).toHaveLength(1);
          if (kind === "same") {
            expect(paths.map((path) => path.split("/").at(-1))).toEqual([
              "currentmicroversion",
              "elements",
              "elements",
            ]);
            expect(paths.some((path) => path.endsWith(`/m/${saved}/elements`))).toBe(true);
          } else {
            expect(paths.filter((path) => path.endsWith("/features"))).toHaveLength(1);
            expect(paths.filter((path) => path.endsWith("/gltf"))).toHaveLength(1);
          }
        }),
    );

    it.effect("Sync advances an unchanged standalone tab and reads it when it changes", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.tabVersion = version(10);
        world.onshape.edit([added("Standalone")]);
        yield* world.import();
        world.onshape.edit([added("Standalone")]);
        world.onshape.calls.length = 0;
        yield* world.sync();
        expect(world.onshape.calls.map(({ path }) => path.split("/").at(-1))).toEqual([
          "currentmicroversion",
          "elements",
        ]);
        expect((yield* world.draft).manifest?.source.microversionId).toBe(
          world.onshape.microversion,
        );
        expect(world.models.stored.base?.microversionId).toBe(world.onshape.microversion);
        world.onshape.tabVersion = version(11);
        world.onshape.edit([added("Changed")]);
        yield* world.sync();
        expect((yield* world.draft).baseFeatures[0]?.name).toBe("Changed");
        expect(world.onshape.calls.filter(({ path }) => path.endsWith("/features"))).toHaveLength(
          1,
        );
      }),
    );

    // Leaving the clean tab that started a send must not strand a sent sibling.
    // Undoing a post-click change must keep redo, including when the step changed
    // both a shared row and a feature on a different tab from the selected one.
    it.effect.each(["leave clean", "undo", "undo both", "undo and redo sent"])(
      "retains document steps: %s",
      (mode) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          const pick = (url: string, revision: number) =>
            world.mirror.importPartStudio(
              { threadId, url },
              { revision, during: (work) => work, picked: true },
            );
          const sentFeature = renamed(sketch, "Sent");
          const left = yield* world.update(yield* world.import(), update(sentFeature));
          const second = yield* pick(URL.replace(ELEMENT, OTHER_TAB), left.revision);
          const [click, sibling] = yield* world.mirror.readDocument({ threadId });
          const combined = mode === "undo both";
          let at = second;
          if (combined || mode === "leave clean") at = yield* pick(URL, at);
          const step = (revision: number, step: "undo" | "redo") =>
            world.mirror.updateDraft({ threadId, revision, operations: [], step }, "user");
          if (mode === "undo and redo sent") {
            const undone = yield* step(at, "undo");
            yield* step(undone.revision, "redo");
          } else if (mode !== "leave clean") {
            const changed = yield* world.mirror.updateDraft(
              {
                threadId,
                revision: at,
                operations: [update(renamed(fillet, "Later"))],
                ...(combined && { variableChanges: [change("width", "70 mm")] }),
              },
              "user",
            );
            at = combined
              ? yield* pick(URL.replace(ELEMENT, OTHER_TAB), changed.revision)
              : changed.revision;
            yield* step(at, "undo");
          }
          world.onshape.edit(base.with(1, sentFeature));
          yield* refresh(world, click!, {}, [sibling!]);
          const now = yield* world.draft;
          expect(now.manifest?.source.microversionId).toBe(world.onshape.microversion);
          expect(now.documentHistory?.undo).toBeFalsy();
          if (mode === "leave clean" || mode === "undo and redo sent") return;
          expect(now.documentHistory?.redo).toBe(true);
          yield* step(now.revision, "redo");
          const all = yield* world.mirror.readDocument({ threadId });
          expect(all[combined ? 1 : 0]!.workingFeatures[3]!.name).toBe("Later");
          if (combined)
            for (const tab of all) expect(tab.variableChanges).toEqual([change("width", "70 mm")]);
        }),
    );

    // The selected tab can change before the reply. A rejected hidden tab must leave the
    // whole document untouched. Undo must stop at the click and never replay sent rows.
    it.effect.each([false, true])(
      "updates both tabs after switching, hidden read fails %s",
      (fail) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          const pick = (url: string, revision: number) =>
            world.mirror.importPartStudio(
              { threadId, url },
              { revision, during: (replace) => replace, picked: true },
            );
          const right = URL.replace(ELEMENT, OTHER_TAB);
          const first = yield* world.setValues(yield* world.import(), change("width", "50 mm"));
          const second = yield* pick(right, first.revision);
          const click = yield* world.draft;
          const later = yield* world.update(second, update(renamed(fillet, "Right")));
          const back = yield* pick(URL, later.revision);
          const edited = yield* world.update(back, update(renamed(sketch, "Left")));
          yield* world.setValues(edited.revision, change("width", "60 mm"));
          const before = yield* world.mirror.readDocument({ threadId });
          world.onshape.editTable([row("width", "50 mm"), row("height", "30 mm"), SIZES[2]!]);
          if (fail) {
            world.onshape.status = (path) =>
              path.endsWith(`/e/${OTHER_TAB}/features`) ? 500 : 200;
            yield* Effect.flip(refresh(world, click));
            expect(yield* world.mirror.readDocument({ threadId })).toEqual(before);
            return;
          }
          yield* refresh(world, click);
          const again = yield* world.restart;
          const check = (left: string, rightName: string, width: string | null) =>
            Effect.gen(function* () {
              const all = yield* again.readDocument({ threadId });
              expect(all.map((t) => t.manifest?.source.elementId)).toEqual([ELEMENT, OTHER_TAB]);
              for (const tab of all) {
                expect(tab.manifest?.source.microversionId).toBe(world.onshape.microversion);
                expect(tab.variableChanges).toEqual(width ? [change("width", width)] : []);
              }
              expect(all[0]!.workingFeatures[1]!.name).toBe(left);
              expect(all[1]!.workingFeatures[3]!.name).toBe(rightName);
              return all[0]!.revision;
            });
          const undo = (revision: number) =>
            again.updateDraft({ threadId, revision, operations: [], step: "undo" }, "user");
          yield* undo(yield* check("Left", "Right", "60 mm"));
          yield* undo(yield* check("Left", "Right", null));
          yield* undo(yield* check(sketch.name, "Right", null));
          yield* check(sketch.name, fillet.name, null);
          expect((yield* again.readDraft({ threadId })).documentHistory?.undo).toBe(false);
        }),
    );

    it.effect.each(["62 mm", "40 mm"])("keeps a later shared width of %s after restart", (width) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        yield* world.import();
        yield* world.setValues(1, change("width", "50 mm"));
        const click = yield* world.draft;
        yield* world.setValues(click.revision, change("width", width));
        world.onshape.editTable([row("width", "50 mm"), row("height", "30 mm"), SIZES[2]!]);
        yield* refresh(world, click);
        const draft = yield* (yield* world.restart).readDraft({ threadId });
        expect(draft.manifest?.source.microversionId).toBe(world.onshape.microversion);
        expect(draft.variableChanges).toEqual([change("width", width)]);
        const history = yield* world.history;
        const start = history.at(-1);
        expect(history[0]?.undoTo).toBe(start?.revision);
        expect(start?.undoTo).toBeNull();
        expect((yield* world.version(start!.revision)).variableChanges).toEqual([]);
      }),
    );

    it.effect("keeps an edit during the shape read on top of main's other field", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const sent = renamed(extrude, "sent");
        yield* world.update(1, update(sent));
        const click = yield* world.draft;
        const merged = { ...sent, suppressed: true };
        world.onshape.edit(base.with(2, merged));
        world.onshape.before = (path) =>
          path.endsWith("/tessellatededges")
            ? world
                .update(click.revision, update(renamed(sent, "later")))
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void;
        yield* refresh(world, click);
        const draft = yield* world.draft;
        expect(draft.workingFeatures).toEqual(base.with(2, renamed(merged, "later")));
        expect(draft.operations).toEqual([update(renamed(merged, "later"))]);
      }),
    );

    it.effect("retargets later edits to the id assigned by the merge and keeps undo on main", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const local = added("temporary");
        const actual = { ...local, featureId: id("actual") };
        yield* world.update(1, {
          _tag: "add-feature",
          feature: local,
          afterFeatureId: fillet.featureId,
        });
        const click = yield* world.draft;
        const look: CadPartLook = {
          madeBy: local.featureId,
          nth: 0,
          name: "New part",
          given: { min: [0, 0, 0], max: [1, 1, 1], count: 1 },
        };
        const edit = yield* world.update(click.revision, update(renamed(local, "later")));
        yield* world.mirror.updateDraft(
          { threadId, revision: edit.revision, operations: [], partLooks: [look] },
          "user",
        );
        world.onshape.edit([...base, actual]);
        yield* refresh(world, click, { temporary: actual.featureId });
        const draft = yield* world.draft;
        expect(draft.operations).toEqual([update(renamed(actual, "later"))]);
        expect(draft.partLooks).toEqual([{ ...look, madeBy: actual.featureId }]);
        const history = yield* world.history;
        const last = history.find((one) => one.revision === history[0]?.undoTo)!;
        expect((yield* world.version(last.revision)).partLooks ?? []).toEqual([]);
        expect((yield* world.version(last.undoTo!)).workingFeatures).toEqual([...base, actual]);
        expect(history.at(-1)?.revision).toBe(last.undoTo);
      }),
    );

    // Later edits have no consent to overwrite a teammate's change outside the send.
    it.effect.each(["rename", "delete", "variable"] as const)(
      "keeps the old draft and its history for a teammate's %s",
      (what) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          yield* world.import();
          yield* world.update(1, update(renamed(sketch, "sent")));
          const click = yield* world.draft;
          if (what === "variable") {
            yield* world.setValues(click.revision, change("width", "53 mm"));
            world.onshape.table = [row("width", "48 mm"), ...SIZES.slice(1)];
          } else yield* world.update(click.revision, update(renamed(fillet, "later")));
          world.onshape.edit(
            what === "delete"
              ? click.workingFeatures.slice(0, -1)
              : click.workingFeatures.with(3, renamed(fillet, "theirs")),
          );
          const before = yield* world.draft;
          const history = yield* world.history;
          expect(yield* Effect.flip(refresh(world, click))).toEqual(requestError("draft-changed"));
          expect(yield* world.draft).toEqual(before);
          expect(yield* world.history).toEqual(history);
        }),
    );

    // An undo can remove a name or just one field of an appearance. The previous
    // Onshape appearance is not in the click, so dropping that undo would be silent.
    it.effect.each(["name", "color"] as const)("leaves an undone %s intact", (what) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const look: CadPartLook = {
          madeBy: extrude.featureId,
          nth: 0,
          name: "Bracket",
          given: { min: [0, 0, 0], max: [1, 1, 1], count: 1 },
        };
        const paint = (revision: number, partLooks: CadPartLook[]) =>
          world.mirror.updateDraft({ threadId, revision, operations: [], partLooks }, "user");
        yield* paint(1, what === "name" ? [look] : [{ ...look, color: [1, 2, 3] }]);
        const click = yield* world.draft;
        yield* paint(click.revision, what === "name" ? [] : [look]);
        world.onshape.edit(base);
        const before = yield* world.draft;
        expect(yield* Effect.flip(refresh(world, click))).toEqual(requestError("draft-changed"));
        expect(yield* world.draft).toEqual(before);
      }),
    );

    it.effect("accepts the verified spelling of a sent field while preserving its later edit", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(sketch, "sent")));
        const click = yield* world.draft;
        yield* world.update(click.revision, update(renamed(sketch, "later")));
        world.onshape.edit(base.with(1, renamed(sketch, "Sent")));
        yield* refresh(world, click);
        expect((yield* world.draft).operations).toEqual([update(renamed(sketch, "later"))]);
      }),
    );

    it.effect.each(["replacement", "unreadable", "moved main"] as const)(
      "refuses a stale refresh after %s",
      (why) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.import();
          yield* world.update(1, update(renamed(sketch, "sent")));
          const click = yield* world.draft;
          if (why === "replacement") yield* world.import(click.revision);
          yield* world.update((yield* world.draft).revision, update(renamed(sketch, "later")));
          if (why === "unreadable") yield* world.fs.writeFileString(world.workingPath, "{");
          world.onshape.edit(click.workingFeatures);
          const run = refresh(world, click);
          if (why === "moved main") world.onshape.edit(base);
          const before = yield* world.draft;
          expect(yield* Effect.flip(run)).toEqual(
            requestError(why === "moved main" ? "main-keeps-changing" : "draft-changed"),
          );
          expect(yield* world.draft).toEqual(before);
        }),
    );
  });

  // Sync can overwrite a different field on the same feature, ask about identical edits, lose
  // adds/deletes or a table change, replay a stale answer, or let undo put the old main back.
  describe("sync keeping unsent work", () => {
    it.effect("fits draft operations on the new features, including after restart and undo", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const first = yield* world.update(1, update(renamed(extrude, "ours")));
        const { revision } = yield* world.update(
          first.revision,
          { _tag: "add-feature", feature: added("extra"), afterFeatureId: extrude.featureId },
          { _tag: "delete-feature", featureId: fillet.featureId },
        );
        const changed = { ...extrude, suppressed: true, futureField: { unknown: true } };
        const main = [variable, sketch, changed, fillet, added("theirs")];
        world.onshape.edit(main);
        yield* world.mirror.sync({ threadId, keep: { revision } });
        const draft = yield* (yield* world.restart).readDraft({ threadId });
        expect(draft.baseFeatures).toEqual(main);
        // A fresh history must not orphan a placement of an unsent feature.
        const placed = { _tag: "draft", since: 1, madeBy: id("extra"), nth: 0 } as const;
        expect(
          asInDraft(
            placed,
            {
              since: draft.placementSince ?? draft.historySince,
              fromOnshape: new Set(main.map((one) => one.featureId)),
            },
            [],
          ),
        ).toEqual(placed);
        expect(draft.workingFeatures).toEqual([
          variable,
          sketch,
          renamed(changed, "ours"),
          added("theirs"),
          added("extra"),
        ]);
        const history = yield* world.history;
        const before = history.find((one) => one.revision === history[0]?.undoTo);
        const start = history.at(-1);
        expect(before?.undoTo).toBe(start?.revision);
        expect(start!.revision).toBeGreaterThan(revision);
        expect((yield* world.version(before!.revision)).workingFeatures).toEqual(
          main.with(2, renamed(changed, "ours")),
        );
        expect((yield* world.version(start!.revision)).workingFeatures).toEqual(main);
      }),
    );

    it.effect.each(["local", "main"] as const)(
      "asks once, then takes only conflicting fields from %s",
      (use) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          yield* world.import();
          const ours = { ...renamed(extrude, "ours"), suppressed: true };
          yield* world.update(1, update(ours));
          const { revision } = yield* world.setValues(
            2,
            change("width", "50 mm"),
            change("half", "#width / 3"),
          );
          const before = yield* world.draft;
          world.onshape.table = [row("width", "42 mm"), ...SIZES.slice(1)];
          world.onshape.edit(base.with(2, renamed(extrude, "theirs")));
          const microversionId = world.onshape.microversion;
          const error = yield* Effect.flip(world.mirror.sync({ threadId, keep: { revision } }));
          expect(error).toMatchObject({
            reason: "draft-has-edits",
            syncConflict: {
              microversionId,
              conflicts: [
                { _tag: "same-field", field: "name", local: "ours", main: "theirs" },
                { _tag: "variable-value", local: "50 mm", main: "42 mm" },
              ],
            },
          });
          expect(yield* world.draft).toEqual(before);
          expect(world.models.saves).toHaveLength(1);
          yield* world.mirror.sync({
            threadId,
            keep: { revision, resolution: { microversionId, use } },
          });
          const draft = yield* world.draft;
          expect(draft.workingFeatures[2]).toEqual(use === "main" ? renamed(ours, "theirs") : ours);
          expect(draft.variableChanges).toEqual(
            use === "main" ? [change("half", "#width / 3")] : before.variableChanges,
          );
        }),
    );

    // Old encodings and unrepresentable history need a way out. A deleted body must take
    // its appearance only with consent. New parameters cannot silently move to the end.
    it.effect("leaves an older API draft alone when the incoming features differ", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const { revision } = yield* world.update(1, update(renamed(extrude, "ours")));
        const file = world.path.join(world.directory, "..", "local-copy.json");
        const text = yield* world.fs.readFileString(file);
        yield* world.fs.writeFileString(
          file,
          text.replace('"apiVersion":"v17"', '"apiVersion":"v16"'),
        );
        world.onshape.edit([...base, added("new")]);
        const mirror = yield* world.restart;
        expect(yield* Effect.flip(mirror.sync({ threadId, keep: { revision } }))).toEqual(
          requestError("draft-has-edits"),
        );
        expect((yield* mirror.readDraft({ threadId })).manifest?.apiVersion).toBe("v16");
      }),
    );

    it.effect(
      "keeps an inserted parameter exactly where it was when main edited another feature",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.import();
          const parameters = extrude.parameters;
          if (!Array.isArray(parameters)) return assert.fail("expected extrude parameters");
          const ours = {
            ...extrude,
            parameters: [
              ...parameters.slice(0, 1),
              { parameterId: "new", value: "A" },
              ...parameters.slice(1),
            ],
          };
          const { revision } = yield* world.update(1, update(ours));
          world.onshape.edit([...base, added("new")]);
          yield* world.mirror.sync({ threadId, keep: { revision } });
          expect((yield* world.draft).workingFeatures[2]).toEqual(ours);
        }),
    );

    it.effect("asks before losing a body name with the feature deleted in main", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
        const look = { madeBy: fillet.featureId, nth: 0, name: "Plate", given };
        const { revision } = yield* world.mirror.updateDraft(
          { threadId, revision: 1, operations: [], partLooks: [look] },
          "agent",
        );
        world.onshape.edit(base.slice(0, -1));
        const failure = yield* Effect.flip(world.mirror.sync({ threadId, keep: { revision } }));
        expect(failure).toMatchObject({
          syncConflict: {
            conflicts: [
              { _tag: "edit-versus-delete", deletedBy: "main", featureId: fillet.featureId },
            ],
          },
        });
        const resolution = { microversionId: world.onshape.microversion, use: "main" } as const;
        yield* world.mirror.sync({ threadId, keep: { revision, resolution } });
        expect((yield* world.draft).partLooks).toBeUndefined();
      }),
    );

    it.effect("accepts a deleted variable even after two edits and protects undo-only work", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        yield* world.import();
        yield* world.setValues(1, change("width", "50 mm"));
        const { revision } = yield* world.setValues(2, change("width", "60 mm"));
        world.onshape.editTable(SIZES.slice(1));
        const resolution = { microversionId: world.onshape.microversion, use: "main" } as const;
        yield* world.mirror.sync({ threadId, keep: { revision, resolution } });
        expect((yield* world.draft).variableChanges).toEqual([]);
        const changed = yield* world.setValues(
          (yield* world.draft).revision,
          change("height", "30 mm"),
        );
        const undone = yield* world.setValues(changed.revision);
        world.onshape.editTable(SIZES.slice(2));
        const restartHistoryAt = world.onshape.microversion;
        expect(yield* Effect.flip(world.mirror.sync({ threadId, keep: undone }))).toMatchObject({
          reason: "draft-has-edits",
          syncHistoryAt: restartHistoryAt,
        });
        expect((yield* world.history)[0]?.redoTo).toBe(changed.revision);
        // Dropping incompatible history must neither drop live edits nor apply consent to another main.
        const live = yield* world.update(undone.revision, update(renamed(extrude, "still mine")));
        expect(yield* Effect.flip(world.mirror.sync({ threadId, keep: live }))).toMatchObject({
          reason: "draft-has-edits",
          syncHistoryAt: restartHistoryAt,
        });
        world.onshape.edit([...base, added("new")]);
        expect(
          yield* Effect.flip(
            world.mirror.sync({
              threadId,
              keep: { ...live, restartHistoryAt },
            }),
          ),
        ).toEqual(requestError("main-keeps-changing"));
        yield* world.mirror.sync({
          threadId,
          keep: { ...live, restartHistoryAt: world.onshape.microversion },
        });
        const result = yield* world.draft;
        expect(result.workingFeatures[2]?.name).toBe("still mine");
        const [now] = yield* world.history;
        expect(now?.redoTo).toBeNull();
        expect((yield* world.version(now!.undoTo!)).workingFeatures).toEqual(result.baseFeatures);
      }),
    );

    it.effect("refuses an answer for another main or an edit made during the read", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const { revision } = yield* world.update(1, update(renamed(extrude, "ours")));
        world.onshape.edit(base.with(2, renamed(extrude, "theirs")));
        const resolution = { microversionId: world.onshape.microversion, use: "main" } as const;
        world.onshape.edit(base.with(2, renamed(extrude, "newer")));
        expect(
          yield* Effect.flip(world.mirror.sync({ threadId, keep: { revision, resolution } })),
        ).toEqual(requestError("main-keeps-changing"));
        world.onshape.before = (path) =>
          path.endsWith("/gltf")
            ? world
                .update(revision, update(renamed(sketch, "meanwhile")))
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void;
        expect(
          yield* Effect.flip(
            world.mirror.sync({
              threadId,
              keep: {
                revision,
                resolution: { ...resolution, microversionId: world.onshape.microversion },
              },
            }),
          ),
        ).toEqual(requestError("draft-changed"));
        expect(names((yield* world.draft).workingFeatures)).toContain("meanwhile");
        expect(world.models.saves).toHaveLength(1);
      }),
    );

    it.effect("does not ask for a change both made or turn an undone edit into a live one", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const same = renamed(extrude, "both");
        yield* world.update(1, update(same));
        yield* world.update(2, update(renamed(sketch, "undone")));
        const { revision } = yield* world.update(3, update(sketch));
        world.onshape.edit(base.with(2, same));
        yield* world.mirror.sync({ threadId, keep: { revision } });
        expect((yield* world.draft).operations).toEqual([]);
        const [now] = yield* world.history;
        expect((yield* world.version(now!.redoTo!)).workingFeatures).toEqual(
          base.with(2, same).with(1, renamed(sketch, "undone")),
        );
      }),
    );
  });

  // Titles name the failures in the lane's list for V2.
  describe("values of a Variable Studio", () => {
    const withTable = Effect.gen(function* () {
      const world = yield* makeWorld;
      world.onshape.table = SIZES;
      yield* world.import();
      return { ...world, draft: world.draft, start: yield* world.draft };
    });
    const count = (world: { readonly mirror: CadMirror.CadMirror["Service"] }) =>
      world.mirror.status({ threadId }).pipe(
        Stream.runHead,
        Effect.map((status) => Option.getOrThrow(status).copy?.operationCount),
      );

    it.effect("D1 S5 S6 are changed, counted, undone and kept over a restart", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const { start } = world;
        expect(start.variableStudios).toEqual([
          { elementId: TABLE, name: "Sizes", variables: SIZES, usedBy: ["Part Studio 2"] },
        ]);
        expect(yield* count(world)).toBe(0);

        const changed = yield* world.setValues(start.revision, change("width", " 50 mm "));
        const draft = yield* world.draft;
        expect(draft.variableChanges).toEqual([change("width", "50 mm")]);
        expect(draft.operations).toEqual([]);
        expect(yield* count(world)).toBe(1);
        expect(yield* (yield* world.restart).readDraft({ threadId })).toEqual(draft);

        const [now, before] = yield* world.history;
        expect(now).toMatchObject({ undoTo: start.revision, changesVariables: true });
        expect(before).not.toHaveProperty("changesVariables");
        const older = yield* world.version(start.revision);
        expect(older.variableChanges).toEqual([]);
        const undone = yield* world.setValues(changed.revision, ...older.variableChanges);
        expect((yield* world.history)[0]).toMatchObject({ redoTo: changed.revision });
        expect((yield* world.version(changed.revision)).variableChanges).toEqual([
          change("width", "50 mm"),
        ]);

        // Its old value again is no change.
        yield* world.setValues(undone.revision, change("width", " 40 mm "));
        expect((yield* world.draft).variableChanges).toEqual([]);
        expect(yield* count(world)).toBe(0);
      }),
    );

    it.effect("D2 are not dropped unasked, and go when the user agrees", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const { revision } = yield* world.setValues(world.start.revision, change("width", "50 mm"));
        world.onshape.edit([...base, added("theirs")]);
        for (const replace of [world.sync(), world.import(), world.startPart()])
          expect(yield* Effect.flip(replace)).toEqual(requestError("draft-has-edits"));
        yield* world.sync(revision);
        const draft = yield* world.draft;
        expect(draft).toMatchObject({ variableChanges: [], operations: [] });
        expect(names(draft.baseFeatures)).toContain("theirs");

        // Main has not moved this time.
        const again = yield* world.setValues(draft.revision, change("width", "50 mm"));
        yield* world.sync(again.revision);
        expect((yield* world.draft).variableChanges).toEqual([]);
      }),
    );

    it.effect("D3 stop a sync when the table changed, also while redo leads to one", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const { revision } = yield* world.setValues(world.start.revision, change("width", "50 mm"));
        const theirs = [row("width", "44 mm"), ...SIZES.slice(1)];
        world.onshape.editTable(theirs);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));

        yield* world.setValues(revision);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
        const undone = yield* world.draft;
        yield* world.sync(undone.revision);
        const draft = yield* world.draft;
        expect(draft.variableStudios[0]?.variables).toEqual(theirs);
        expect((yield* world.history).map(({ undoTo, redoTo }) => [undoTo, redoTo])).toEqual([
          [null, null],
        ]);
      }),
    );

    it.effect("D3 stay when a sync finds the same table", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        yield* world.setValues(world.start.revision, change("width", "50 mm"));
        // Another tab changed. A finished value may be written another way, and spaces mean nothing.
        world.onshape.editTable([row("width", "40 mm", "0.04 meter"), ...SIZES.slice(1)]);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.variableChanges).toEqual([change("width", "50 mm")]);
        expect(draft.manifest?.source.microversionId).toBe(version(2));
      }),
    );

    it.effect.each([
      ["cannot be reached", null],
      ["is refused", 403],
      ["takes too long", 408],
    ] as const)("D2 stay, with the reason, when the table %s for a sync", ([, status]) =>
      Effect.gen(function* () {
        const world = yield* withTable;
        yield* world.setValues(world.start.revision, change("width", "50 mm"));
        const draft = yield* world.draft;
        world.onshape.edit(base);
        const failure = new OnshapeUnavailableError({
          maybeSent: true,
          ...(status !== null && { answer: "failed" }),
        });
        const isTable = (path: string) => path.endsWith(`/e/${TABLE}/variables`);
        if (status === null) world.onshape.fails = ({ path }) => (isTable(path) ? failure : null);
        else world.onshape.status = (path) => (isTable(path) ? status : 200);
        expect(yield* Effect.flip(world.sync())).toEqual(failure);
        expect(yield* world.draft).toEqual(draft);
      }),
    );

    it.effect("D2 stay when only a table without values cannot be read, now or before", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        world.onshape.hasSecondTable = true;
        const isSecond = (path: string) => path.endsWith(`/e/${OTHER_TAB}/variables`);
        world.onshape.status = (path) => (isSecond(path) ? 403 : 200);
        yield* world.import();
        const { revision, variableStudios } = yield* world.draft;
        expect(variableStudios).toHaveLength(1);
        yield* world.setValues(revision, change("width", "50 mm"));
        world.onshape.edit(base);
        yield* world.sync();
        // It can be read again, which changes nothing about the other one.
        world.onshape.status = () => 200;
        world.onshape.edit(base);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.variableStudios).toHaveLength(2);
        expect(draft.variableChanges).toEqual([change("width", "50 mm")]);
      }),
    );

    it.effect(
      "D2 ask before another part takes their place, also when its table cannot be read",
      () =>
        Effect.gen(function* () {
          const world = yield* withTable;
          yield* world.setValues(world.start.revision, change("width", "50 mm"));
          world.onshape.status = (path) => (path.endsWith(`/e/${TABLE}/variables`) ? 403 : 200);
          const url = URL.replace(ELEMENT, OTHER_TAB);
          const refused = yield* Effect.flip(world.mirror.importPartStudio({ threadId, url }));
          expect(refused).toEqual(requestError("draft-has-edits"));
        }),
    );

    it.effect("D4 do not stand in the way of a draft that only changes features", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        yield* world.update(world.start.revision, update(renamed(sketch, "Mine")));
        world.onshape.editTable([row("width", "44 mm"), ...SIZES.slice(1)]);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(names(draft.workingFeatures)).toContain("Mine");
        expect(draft.variableStudios[0]?.variables[0]?.expression).toBe("44 mm");
      }),
    );

    it.effect("D5 are in a milestone, and only fit the table they were made on", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const changed = yield* world.setValues(world.start.revision, change("width", "50 mm"));
        const { milestoneId } = yield* world.mirror.saveMilestone(
          { threadId, revision: changed.revision, name: "Wide" },
          "user",
        );
        const { draft: kept } = yield* world.mirror.milestoneDraft({ threadId, milestoneId });
        expect(kept.variableChanges).toEqual([change("width", "50 mm")]);

        const undone = yield* world.setValues(changed.revision);
        yield* world.mirror.restoreMilestone({ threadId, milestoneId, ...undone });
        const restored = yield* world.draft;
        expect(restored.variableChanges).toEqual([change("width", "50 mm")]);

        world.onshape.editTable([row("width", "44 mm"), ...SIZES.slice(1)]);
        yield* world.sync(restored.revision);
        const { revision } = yield* world.draft;
        const restore = world.mirror.restoreMilestone({ threadId, milestoneId, revision });
        expect(yield* Effect.flip(restore)).toEqual(requestError("milestone-of-older-base"));
      }),
    );

    it.effect("D6 stay when the working file is edited", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        yield* world.setValues(world.start.revision, change("width", "50 mm"));
        yield* world.editWorking((features) => [...features, added("by an agent")]);
        const draft = yield* world.draft;
        expect(draft.operations).toHaveLength(1);
        expect(draft.variableChanges).toEqual([change("width", "50 mm")]);
        expect((yield* world.history)[0]).toMatchObject({ changesVariables: true });
      }),
    );

    it.effect("D7 a copy from an older version of the app can still be read", () =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const file = world.path.join(world.path.dirname(world.directory), "local-copy.json");
        const stored = JSON.parse(yield* world.fs.readFileString(file));
        delete stored.variableStudios;
        delete stored.variableChanges;
        delete stored.tablesRead;
        yield* world.fs.writeFileString(file, JSON.stringify(stored));
        const draft = yield* (yield* world.restart).readDraft({ threadId });
        expect(draft).toEqual({ ...world.start, variableStudios: [] });
        // Main has not moved, and the tables come all the same. Then there is nothing left to read.
        yield* world.sync();
        expect((yield* world.draft).variableStudios).toEqual(world.start.variableStudios);
        const calls = world.onshape.calls.length;
        yield* world.sync();
        expect(world.onshape.calls).toHaveLength(calls + 1);
      }),
    );

    it.effect("U1 a link for an empty thread brings all that any other import does", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        const input = { threadId, url: URL, onlyIfEmpty: true };
        yield* world.mirror.importPartStudio(input);
        // Nobody waits for the rest of it: neither who else has the table nor the shape comes later.
        expect(world.onshape.calls.some(({ path }) => path.endsWith("/gltf"))).toBe(true);
        const draft = yield* world.draft;
        expect(draft.variableStudios[0]?.usedBy).toEqual(["Part Studio 2"]);
        // Also at the moment it is saved, whatever has come into the thread by then.
        const refused = yield* Effect.flip(world.mirror.importPartStudio(input));
        expect(refused).toMatchObject({ reason: "has-a-cad" });
        expect(yield* world.draft).toEqual(draft);
      }),
    );

    it.effect(
      "U1 U5 name who uses a table through another one, by the names of the last sync",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          world.onshape.others = [
            { name: "Uses nothing", type: "PARTSTUDIO", uses: null },
            { name: "Side plate", type: "PARTSTUDIO", uses: 2 },
            { name: "More sizes", type: "VARIABLESTUDIO", uses: "table" },
          ];
          yield* world.import();
          const { revision, variableStudios } = yield* world.draft;
          expect(variableStudios[0]?.usedBy).toEqual(["Part Studio 2", "Side plate"]);
          yield* world.setValues(revision, change("width", "50 mm"));
          world.onshape.others = [];
          world.onshape.edit(base);
          yield* world.sync();
          const draft = yield* world.draft;
          expect(draft.variableStudios[0]?.usedBy).toEqual(["Part Studio 2"]);
          expect(draft.variableChanges).toEqual([change("width", "50 mm")]);
        }),
    );

    it.effect.each(["refused", "unreachable", "slow"] as const)(
      "U2 say nothing about others when a tab is %s, and the part opens",
      (about) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.onshape.table = SIZES;
          const isOther = (path: string) => path.endsWith(`/e/${OTHER_TAB}/variables`);
          const asked = yield* Deferred.make<void>();
          if (about === "refused") world.onshape.status = (path) => (isOther(path) ? 403 : 200);
          if (about === "unreachable")
            world.onshape.fails = ({ path }) =>
              isOther(path) ? new OnshapeUnavailableError({ maybeSent: true }) : null;
          if (about === "slow")
            world.onshape.before = (path) =>
              isOther(path)
                ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void;
          const importing = yield* Effect.forkChild(world.import());
          if (about === "slow") {
            yield* Deferred.await(asked);
            yield* TestClock.adjust("10 seconds");
          }
          yield* Fiber.join(importing);
          const [table] = (yield* world.draft).variableStudios;
          expect(table).toEqual({ elementId: TABLE, name: "Sizes", variables: SIZES });
        }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("U4 a table that could not be read is read with the next sync", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        world.onshape.status = (path) => (path.endsWith(`/e/${TABLE}/variables`) ? 503 : 200);
        yield* world.import();
        expect((yield* world.draft).variableStudios).toEqual([]);
        world.onshape.status = () => 200;
        yield* world.sync();
        expect((yield* world.draft).variableStudios).toHaveLength(1);
      }),
    );

    it.effect("U6 a table that cannot be changed is not read again for that", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        world.onshape.nested = true;
        yield* world.import();
        const { length } = world.onshape.calls;
        yield* world.sync();
        expect(world.onshape.calls).toHaveLength(length + 1);
        expect(yield* world.history).toHaveLength(1);
      }),
    );

    it.effect("U3 cost a part without a table nothing", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const reads = world.onshape.calls.filter(({ path }) => path.endsWith("/variables"));
        expect(reads).toHaveLength(1);
      }),
    );

    it.effect.each([
      ["of a row that does not exist", [change("depth", "1 mm")]],
      ["that is empty", [change("width", " ")]],
      ["that is there twice", [change("width", "1 mm"), change("width", "2 mm")]],
      [
        "of another tab",
        [{ ...change("width", "1 mm"), elementId: OnshapeElementId.make(ELEMENT) }],
      ],
    ] as const)("S1 refuse a value %s", ([, values]) =>
      Effect.gen(function* () {
        const world = yield* withTable;
        const refused = yield* Effect.flip(world.setValues(world.start.revision, ...values));
        expect(refused).toEqual(requestError("invalid-edit"));
        expect(yield* world.draft).toEqual(world.start);
      }),
    );

    it.effect("S2 come from the whole table, also when the part has only some of it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        world.onshape.inserted = ["width"];
        yield* world.import();
        const draft = yield* world.draft;
        expect(draft.variableTables[0]?.variables).toHaveLength(1);
        expect(draft.variableStudios[0]?.variables).toEqual(SIZES);
      }),
    );

    it.effect.each([
      ["in another document", { referenceDocumentId: "9".repeat(24) }],
      ["of this document by its id", { referenceDocumentId: DOCUMENT }],
      ["of a fixed version", { referenceVersionId: DOCUMENT }],
      ["with a configuration", { configurationIdToValue: { size: "large" } }],
      ["with another one inside", { nested: true }],
      ["that cannot be read", { status: 403 }],
      ["that cannot be reached", { failure: new OnshapeUnavailableError({ maybeSent: true }) }],
      ["that is too large", { failure: new OnshapeTooLargeError({ limitBytes: 1 }) }],
    ] as const)("S3 A2 leave out a table %s, and the part opens", ([, about]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        if ("nested" in about) world.onshape.nested = true;
        else if ("failure" in about)
          world.onshape.fails = ({ path }) =>
            path.endsWith(`/e/${TABLE}/variables`) ? about.failure : null;
        else if ("status" in about)
          world.onshape.status = (path) =>
            path.endsWith(`/e/${TABLE}/variables`) ? about.status : 200;
        else world.onshape.reference = about;
        yield* world.import();
        const draft = yield* world.draft;
        expect(draft.baseFeatures).toHaveLength(base.length);
        expect(draft.variableTables[0]?.variables).toEqual(SIZES);
        expect(draft.variableStudios).toEqual([]);
        // Whoever has to go there needs its name. That of a tab elsewhere would take another request.
        const isElsewhere =
          "referenceDocumentId" in about && about.referenceDocumentId !== DOCUMENT;
        expect(draft.manifest?.fixedStudioNames).toEqual(
          isElsewhere ? undefined : { [TABLE]: "Sizes" },
        );
        const lists = world.onshape.calls.filter(({ path }) => path.endsWith("/elements"));
        expect(lists).toHaveLength(1);
        // Of the one tab only when no other name is wanted.
        expect(lists[0]?.query).toEqual(isElsewhere ? { elementId: ELEMENT } : undefined);
      }),
    );

    /** The part's own answer, with these rows in the table it uses. */
    const withListed = (rows: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        world.onshape.nested = true;
        world.onshape.listed = rows;
        yield* world.import();
        return world;
      });
    const nestedRow = (value: unknown) => ({ ...row("width", ""), expression: null, value });

    it.effect("S5 open a part whose table has another one inside, as Onshape answers it", () =>
      Effect.gen(function* () {
        const own = row("wall", "3 mm", "0.003 meter");
        const world = yield* withListed([nestedRow("0.04 meter"), own]);
        const draft = yield* world.draft;
        expect(draft.baseFeatures).toHaveLength(base.length);
        expect(draft.variableTables[0]?.variables).toEqual([nestedRow("0.04 meter"), own]);
        expect(draft.variableStudios).toEqual([]);
        // It is read again from disk, and can be edited.
        yield* world.update(1, update(renamed(extrude, "Mine")));
        expect((yield* world.draft).variableTables).toEqual(draft.variableTables);
      }),
    );

    it.effect("S5 open a part whatever is odd about a row, and keep its name", () =>
      Effect.gen(function* () {
        const { expression: _expression, value: _value, ...bare } = row("bare", "");
        const world = yield* withListed([
          bare,
          { ...nestedRow(null), type: null, description: null },
          { ...nestedRow(5), name: "number" },
          { ...nestedRow("1 meter"), name: null },
          null,
          "wall",
        ]);
        const { variableTables } = yield* world.draft;
        const none = { expression: null, value: null };
        expect(variableTables[0]?.variables).toEqual([
          { ...bare, ...none },
          { ...nestedRow(null), type: "UNKNOWN", description: null },
          { ...nestedRow(null), name: "number" },
        ]);
      }),
    );

    it.effect.each([
      ["sends what Weaver cannot read", { microversion: "none" }, "unreadable"],
      ["answers with an error", { status: () => 503 }, "failed"],
      [
        "never answers",
        { fails: () => new OnshapeUnavailableError({ maybeSent: true }) },
        undefined,
      ],
    ] as const)(
      "S7 Onshape %s, and only without an answer is it the connection",
      ([, about, answer]) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          Object.assign(world.onshape, { table: SIZES, ...about });
          const failure = yield* Effect.flip(world.import());
          expect(failure).toMatchObject({ _tag: "OnshapeUnavailableError", maybeSent: true });
          expect("answer" in failure ? failure.answer : undefined).toBe(answer);
          expect(failure.message.includes("not the connection")).toBe(answer !== undefined);
        }),
    );

    it.effect.each([
      ["no expression", null],
      ["an empty one", " "],
    ])("S6 leave a table as it is when a row of its own has %s", ([, expression]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = [...SIZES, { ...row("odd", ""), expression } as Row];
        yield* world.import();
        const draft = yield* world.draft;
        // A write replaces every row, so this one would be lost.
        expect(draft.variableStudios).toEqual([]);
        expect(draft.variableTables[0]?.variables.at(-1)?.expression).toBeNull();
      }),
    );

    it.effect("S4 are read again when somebody saves in between", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        let reads = 0;
        world.onshape.after = (path) => {
          if (path.endsWith(`/e/${TABLE}/variables`) && reads++ === 0)
            world.onshape.editTable([row("width", "44 mm"), ...SIZES.slice(1)]);
        };
        yield* world.import();
        const draft = yield* world.draft;
        expect(reads).toBe(2);
        expect(draft.variableStudios[0]?.variables[0]?.expression).toBe("44 mm");
        expect(draft.manifest?.source.microversionId).toBe(version(2));
      }),
    );
  });

  describe("sync", () => {
    it.effect("costs one call when nothing changed", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        world.onshape.calls.length = 0;
        yield* world.sync();
        expect(world.onshape.calls).toHaveLength(1);
        const { manifest, ...rest } = yield* world.draft;
        expect({ ...rest, manifest: { ...manifest, syncedAt: "", mainAt: "" } }).toEqual({
          ...before,
          manifest: { ...before.manifest, syncedAt: "", mainAt: "" },
        });
      }),
    );

    it.effect("follows main when the draft has no edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        world.onshape.edit([variable, sketch, renamed(extrude, "Theirs"), fillet]);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.revision).toBe(2);
        expect(names(draft.workingFeatures)).toEqual(["#height", "Sketch 1", "Theirs", "Fillet 1"]);
        expect(draft.operations).toEqual([]);
        expect((yield* world.readWorking).revision).toBe(2);
        expect(yield* world.keptAside).toEqual([]);
      }),
    );

    it.effect("never drops edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        world.onshape.edit([variable, sketch, renamed(extrude, "Theirs"), fillet]);

        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
        expect(yield* Effect.flip(world.import())).toEqual(requestError("draft-has-edits"));
        expect(yield* world.draft).toEqual(before);
        expect(world.models.saves).toHaveLength(1);

        yield* world.sync(2);
        const after = yield* world.draft;
        expect(names(after.workingFeatures)).toContain("Theirs");
        expect(after.revision).toBe(3);
        expect(yield* world.keptAside).toEqual([]);
      }),
    );

    it.effect("counts an unreadable working file as edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.fs.writeFileString(world.workingPath, "{ half an edit");
        world.onshape.edit([variable]);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
        expect(yield* world.fs.readFileString(world.workingPath)).toBe("{ half an edit");
        // The user agreed to lose a revision, and this text was never part of one.
        yield* world.sync(1);
        expect(names((yield* world.draft).workingFeatures)).toEqual(["#height"]);
        expect(yield* world.keptAside).toEqual(["{ half an edit"]);
        // Once kept aside it is safe, so it does not block the next sync.
        world.onshape.edit([variable, sketch]);
        yield* world.sync();
      }),
    );

    it.effect("moves the base forward under edits when only another tab changed", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        world.onshape.edit(base);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.manifest?.source.microversionId).toBe(version(2));
        expect(names(draft.workingFeatures)).toContain("Mine");
        expect(draft.operations).toHaveLength(1);
        expect((yield* world.readWorking).revision).toBe(draft.revision);
      }),
    );

    it.effect("drops edits on request even when main is unchanged", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        yield* world.sync(2);
        const draft = yield* world.draft;
        expect(draft.operations).toEqual([]);
        expect(draft.revision).toBe(3);
        expect((yield* world.readWorking).features).toEqual(base);
      }),
    );

    it.effect.each([undefined, 1])(
      "keeps an edit made while it was reading (discardRevision %s)",
      (discardRevision) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.import();
          world.onshape.edit([variable]);
          world.onshape.before = (path) =>
            path.endsWith("/tessellatededges")
              ? world.update(1, update(renamed(extrude, "Mine"))).pipe(Effect.orDie, Effect.asVoid)
              : Effect.void;
          expect(yield* Effect.flip(world.sync(discardRevision))).toEqual(
            requestError(discardRevision ? "draft-changed" : "draft-has-edits"),
          );
          expect(names((yield* world.draft).workingFeatures)).toContain("Mine");
        }),
    );

    it.effect("replaces a draft only with the main its caller checked", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Merged")));
        const before = yield* world.draft;
        const refresh = (n: number) =>
          world.mirror.sync({ threadId, discardRevision: 2, expectedMicroversionId: version(n) });

        // Main holds the merged draft at 2. Someone restores the old version before the sync looks.
        const merged = before.workingFeatures;
        world.onshape.edit(merged);
        world.onshape.edit(base);
        world.onshape.calls.length = 0;
        expect(yield* Effect.flip(refresh(2))).toEqual(requestError("main-keeps-changing"));
        expect(world.onshape.calls).toHaveLength(1);

        // Or once while it reads the variables, which it would otherwise follow.
        world.onshape.edit(merged);
        let restores = 0;
        world.onshape.after = (path) => {
          if (path.endsWith("/variables") && restores++ === 0) world.onshape.edit(base);
        };
        expect(yield* Effect.flip(refresh(4))).toEqual(requestError("main-keeps-changing"));
        expect(yield* world.draft).toEqual(before);
        expect(world.models.saves).toHaveLength(1);

        world.onshape.after = () => {};
        world.onshape.edit(merged);
        const checked = world.onshape.microversion;
        yield* world.mirror.sync({
          threadId,
          discardRevision: 2,
          expectedMicroversionId: checked,
        });
        const after = yield* world.draft;
        expect(after.baseFeatures).toEqual(merged);
        expect(after.manifest?.source.microversionId).toBe(checked);
      }),
    );

    it.effect("changes nothing when main is back at the base instead of where it was checked", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        const failure = yield* Effect.flip(
          world.mirror.sync({ threadId, discardRevision: 2, expectedMicroversionId: version(9) }),
        );
        expect(failure).toEqual(requestError("main-keeps-changing"));
        expect(yield* world.draft).toEqual(before);
        // When the base is what the caller checked, the draft goes back to it.
        yield* world.mirror.sync({
          threadId,
          discardRevision: 2,
          expectedMicroversionId: version(1),
        });
        expect((yield* world.draft).operations).toEqual([]);
      }),
    );

    it.effect("replaces a draft only at the revision the user agreed to lose", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Applied")));
        world.onshape.edit([variable, sketch, renamed(extrude, "Applied"), fillet]);
        yield* world.update(2, update(renamed(fillet, "Later")));
        world.onshape.calls.length = 0;
        for (const replace of [world.sync, world.import])
          expect(yield* Effect.flip(replace(2))).toEqual(requestError("draft-changed"));
        expect(names((yield* world.draft).workingFeatures)).toContain("Later");
        yield* world.sync(3);
        expect((yield* world.draft).operations).toEqual([]);
      }),
    );
  });

  it.effect(
    "V6 answers in a version that this app does not speak are refused, and nothing is saved",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const before = yield* world.draft;
        world.onshape.apiVersion = "v18";
        world.onshape.edit([...base, added("Theirs")]);
        expect(yield* Effect.flip(world.sync())).toMatchObject({
          _tag: "OnshapeVersionMismatchError",
          expected: "v17",
          actual: "v18",
        });
        expect(yield* world.draft).toEqual(before);
      }),
  );

  it.effect(
    "V2 V5 a sync reads a copy of an older app again, and keeps its edits and milestones",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { fs, path, directory, mirror } = world;
        yield* world.import();
        const { revision } = yield* world.update(1, update(renamed(extrude, "Mine")));
        yield* mirror.saveMilestone({ threadId, revision, name: "Kept" }, "user");
        const before = yield* world.draft;
        const stored = path.join(directory, "..", "local-copy.json");
        const text = yield* fs.readFileString(stored);
        yield* fs.writeFileString(stored, text.replace('"apiVersion":"v17"', '"apiVersion":"v16"'));
        const updated = yield* world.restart;
        expect((yield* updated.readDraft({ threadId })).manifest?.apiVersion).toBe("v16");

        yield* updated.sync({ threadId });
        const after = yield* updated.readDraft({ threadId });
        expect(after.manifest?.apiVersion).toBe("v17");
        expect(after.operations).toEqual(before.operations);
        const kept = yield* updated.milestones({ threadId }).pipe(Stream.runHead);
        expect(Option.getOrThrow(kept)).toMatchObject([{ name: "Kept", canRestore: true }]);
      }),
  );

  describe("picks whose ids Onshape left out", () => {
    // N1 to N5 in the lane's list: what someone else changed there must not look as if it was always so.
    describe("may be someone else's by the time they are known", () => {
      const picked = (edge: string) => [...base, picking("Picked", edge)];
      /** A copy that knows no ids, with a draft that picks another edge. */
      const draftWithoutIds = Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.losesIds = true;
        world.onshape.edit(picked("theirs before"));
        yield* world.import();
        yield* world.update(1, update(picking("Picked", "mine")));
        return world;
      });
      const unsureIn = (world: Effect.Success<typeof makeWorld>) =>
        Effect.map(world.draft, ({ manifest }) => manifest?.unseenReferences);
      const pick = ["parameters", "entities", "queries", "0"];

      it.effect("discard clears the warning when only another tab has changed", () =>
        Effect.gen(function* () {
          const world = yield* draftWithoutIds;
          world.onshape.tabVersion = version(10);
          world.onshape.edit(picked("theirs now"));
          yield* world.sync();
          world.onshape.losesIds = false;
          yield* world.sync();
          expect(yield* unsureIn(world)).toBeDefined();
          world.onshape.edit(picked("theirs now"));
          world.onshape.calls.length = 0;
          yield* world.sync((yield* world.draft).revision);
          expect(yield* unsureIn(world)).toBeUndefined();
          expect(world.onshape.calls.some(({ path }) => path.endsWith("/features"))).toBe(false);
        }),
      );

      it.effect("which is said after any number of syncs and a restart, until it starts over", () =>
        Effect.gen(function* () {
          const world = yield* draftWithoutIds;
          expect(yield* unsureIn(world)).toBeUndefined();
          // The version that changed it comes without ids too.
          world.onshape.edit(picked("theirs now"));
          yield* world.sync();
          expect(yield* unsureIn(world)).toEqual({ Picked: [pick] });
          world.onshape.losesIds = false;
          yield* world.sync();
          const draft = yield* world.draft;
          expect(draft.baseFeatures.at(-1)).toEqual(picking("Picked", "theirs now"));
          expect(draft.operations).toHaveLength(1);
          expect(yield* unsureIn(world)).toEqual({ Picked: [pick] });
          world.onshape.edit(picked("theirs now"));
          yield* world.sync();
          expect(yield* unsureIn(world)).toEqual({ Picked: [pick] });
          const again = yield* world.restart;
          expect((yield* again.readDraft({ threadId })).manifest?.unseenReferences).toBeDefined();

          const { revision } = yield* world.draft;
          yield* world.import(revision);
          expect(yield* unsureIn(world)).toBeUndefined();
        }),
      );

      it.effect("and not when they are of the version the draft was made on", () =>
        Effect.gen(function* () {
          const world = yield* draftWithoutIds;
          world.onshape.losesIds = false;
          yield* world.sync();
          expect((yield* world.draft).baseFeatures.at(-1)).toEqual(
            picking("Picked", "theirs before"),
          );
          expect(yield* unsureIn(world)).toBeUndefined();
        }),
      );

      it.effect("and no longer after a discard, when the user sees what is there", () =>
        Effect.gen(function* () {
          const world = yield* draftWithoutIds;
          world.onshape.losesIds = false;
          world.onshape.edit(picked("theirs now"));
          yield* world.sync();
          expect(yield* unsureIn(world)).toBeDefined();
          yield* world.sync((yield* world.draft).revision);
          expect((yield* world.draft).operations).toEqual([]);
          expect(yield* unsureIn(world)).toBeUndefined();
        }),
      );

      it.effect("also when only the copy did not know what a milestone knew", () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const { onshape, mirror } = world;
          onshape.edit(picked("theirs before"));
          yield* world.import();
          yield* world.update(1, update(picking("Picked", "mine")));
          const { revision } = yield* world.draft;
          const { milestoneId } = yield* mirror.saveMilestone(
            { threadId, revision, name: "Mine" },
            "user",
          );
          // Another workspace in between, so nothing can fill in what the next list leaves out.
          const elsewhere = URL.replace(WORKSPACE, "b".repeat(24));
          yield* mirror.importPartStudio({ threadId, url: elsewhere, discardRevision: revision });
          onshape.edit(picked("theirs now"));
          onshape.losesIds = true;
          yield* world.import();
          const now = yield* world.draft;
          yield* mirror.restoreMilestone({ threadId, milestoneId, revision: now.revision });
          onshape.losesIds = false;
          yield* world.sync();
          const draft = yield* world.draft;
          expect(draft.baseFeatures.at(-1)).toEqual(picking("Picked", "theirs now"));
          expect(draft.operations).toHaveLength(1);
          expect(yield* unsureIn(world)).toEqual({ Picked: [pick] });
        }),
      );

      it.effect("also after going back to a milestone from before", () =>
        Effect.gen(function* () {
          const world = yield* draftWithoutIds;
          const { revision } = yield* world.draft;
          const { milestoneId } = yield* world.mirror.saveMilestone(
            { threadId, revision, name: "Mine" },
            "user",
          );
          world.onshape.losesIds = false;
          world.onshape.edit(picked("theirs now"));
          yield* world.import(revision);
          const now = yield* world.draft;
          expect(now.manifest?.unseenReferences).toBeUndefined();
          yield* world.mirror.restoreMilestone({ threadId, milestoneId, revision: now.revision });
          expect((yield* world.draft).operations).toHaveLength(1);
          expect(yield* unsureIn(world)).toEqual({ Picked: [pick] });
        }),
      );
    });

    it.effect("are not a change, and do not cost the copy its ids or the user their edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const picked = [...base, picking("Picked", "JHB")];
        world.onshape.edit(picked);
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        world.onshape.losesIds = true;
        world.onshape.edit(picked);
        yield* world.sync();
        const after = yield* world.draft;
        expect(after.manifest?.source.microversionId).toBe(version(3));
        expect(after.baseFeatures).toEqual(before.baseFeatures);
        expect(after.workingFeatures).toEqual(before.workingFeatures);
        expect(after.operations).toEqual(before.operations);

        // Another feature changed too: the rest keep their ids.
        world.onshape.edit([...picked.slice(0, 3), renamed(fillet, "Theirs"), ...picked.slice(4)]);
        yield* world.sync(after.revision);
        const { baseFeatures } = yield* world.draft;
        expect(baseFeatures[2]).toEqual(extrude);
        expect(baseFeatures[3]).toEqual(withoutIds(renamed(fillet, "Theirs")));
        expect(baseFeatures[4]).toEqual(picking("Picked", "JHB"));
      }),
    );

    it.effect("are read again by the next sync, although main is still the same", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([...base, picking("Picked", "JHB")]);
        yield* world.import();
        // Someone picks another edge, and the sync cannot see it.
        world.onshape.losesIds = true;
        world.onshape.edit([...base, picking("Picked", "JTHEIRS")]);
        yield* world.sync();
        const unseen = yield* world.draft;
        expect(unseen.baseFeatures.at(-1)).toEqual(picking("Picked", "JHB"));

        // Asking again brings nothing yet, and costs no more than the list.
        world.onshape.calls.length = 0;
        yield* world.sync();
        expect((yield* world.draft).baseFeatures).toEqual(unseen.baseFeatures);
        expect(world.models.drops).toEqual([]);
        expect(world.onshape.calls.filter(({ path }) => path.endsWith("/features"))).toHaveLength(
          1,
        );
        expect(world.onshape.calls.filter(({ path }) => /tessellated|script/.test(path))).toEqual(
          [],
        );

        world.onshape.losesIds = false;
        yield* world.sync();
        const seen = yield* world.draft;
        expect(seen.manifest?.source).toEqual(unseen.manifest?.source);
        expect(seen.baseFeatures.at(-1)).toEqual(picking("Picked", "JTHEIRS"));
        expect(seen.operations).toEqual([]);

        world.onshape.calls.length = 0;
        yield* world.sync();
        expect(world.onshape.calls).toHaveLength(1);
      }),
    );

    it.effect("come back at the next changed sync, without looking like edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const picked = [...base, picking("Picked", "JHB")];
        world.onshape.losesIds = true;
        world.onshape.edit(picked);
        yield* world.import();
        const { baseFeatures, revision } = yield* world.draft;
        expect(baseFeatures).toEqual(withoutIds(picked));
        yield* world.update(revision, update(renamed(withoutIds(extrude), "Mine")));
        world.onshape.losesIds = false;
        world.onshape.edit(picked);
        yield* world.sync();
        const healed = yield* world.draft;
        expect(healed.baseFeatures).toEqual(picked);
        expect(healed.workingFeatures.filter(({ name }) => name !== "Mine")).toEqual(
          picked.filter(({ name }) => name !== "Extrude 1"),
        );
        expect(healed.operations.map(({ _tag }) => _tag)).toEqual(["update-feature"]);
      }),
    );

    it.effect("still count when the edge was picked while the base had no ids", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const picked = [...base, picking("Picked", "JHB")];
        world.onshape.losesIds = true;
        world.onshape.edit(picked);
        yield* world.import();
        yield* world.update(1, update(picking("Picked", "JHF")));
        expect((yield* world.draft).operations).toEqual([update(picking("Picked", "JHF"))]);
        world.onshape.losesIds = false;
        world.onshape.edit([renamed(variable, "Theirs"), ...picked.slice(1)]);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
        // Regaining the base's id must not replace the one that was picked.
        world.onshape.edit(picked);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.baseFeatures).toEqual(picked);
        expect(draft.operations).toEqual([update(picking("Picked", "JHF"))]);
        yield* world.sync(draft.revision);
        expect((yield* world.draft).workingFeatures).toEqual(picked);
      }),
    );

    it.effect("come back in an edited feature, and leave undo and redo alone", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const picked = [...base, picking("Picked", "JHB")];
        world.onshape.losesIds = true;
        world.onshape.edit(picked);
        yield* world.import();
        const bare = withoutIds(picking("Picked", "JHB"));
        yield* world.update(1, update(renamed(bare, "Mine")));
        yield* world.update(2, update(renamed(bare, "Undone")));
        yield* world.update(3, update(renamed(bare, "Mine")));
        const [before] = yield* world.history;
        expect(before).toMatchObject({ undoTo: 1, redoTo: 3 });
        world.onshape.losesIds = false;
        world.onshape.edit(picked);
        yield* world.sync();
        const { operations } = yield* world.draft;
        expect(operations).toEqual([update(renamed(picking("Picked", "JHB"), "Mine"))]);
        expect((yield* world.history)[0]).toMatchObject({ revision: 5, undoTo: 1, redoTo: 3 });

        // The versions they lead to were saved without ids, and still work, sent whole or in part.
        const old = yield* world.version(1);
        expect(old.workingFeatures).toEqual(picked);
        yield* world.update(5, update(withoutIds(picking("Picked", "JHB"))));
        expect((yield* world.history)[0]).toMatchObject({ undoTo: null, redoTo: 5 });
        expect((yield* world.draft).operations).toEqual([]);
        yield* world.update(
          6,
          ...picked.map((f) => update(f.name === "Picked" ? renamed(f, "Mine") : f)),
        );
        expect((yield* world.history)[0]).toMatchObject({ undoTo: 6, redoTo: 3 });
      }),
    );

    it.effect("tell versions apart by which pick is left, and in what order", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const pick = (node: string, ids: string[]) => ({
          nodeId: node,
          queryString: "",
          deterministicIds: ids,
        });
        const [a, b] = [pick("a", ["JHB"]), pick("b", ["JHC"])];
        const lists = [[a, b], [b], [a], [b, a], [pick("new", []), b]];
        const withPicks = (queries: (typeof lists)[number]): OnshapeFeature => ({
          ...added("Two"),
          parameters: [{ parameterId: "entities", queries }],
        });
        world.onshape.edit([...base, withPicks([a, b])]);
        yield* world.import();
        yield* Effect.forEach(lists.slice(1), (queries, index) =>
          world.update(index + 1, update(withPicks(queries))),
        );
        const history = yield* world.history;
        expect(new Set(history.map(({ contentId }) => contentId)).size).toBe(lists.length);
        expect(history[0]).toMatchObject({ revision: 5, undoTo: 4, redoTo: null });
        yield* Effect.forEach(lists, (queries, index) =>
          Effect.map(world.version(index + 1), ({ workingFeatures }) =>
            expect(workingFeatures.at(-1)).toEqual(withPicks(queries)),
          ),
        );
      }),
    );

    it.effect("tell versions apart while the base has no ids either", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const withPicks = (queries: ReadonlyArray<Record<string, string | string[]>>) =>
          ({
            ...added("Two"),
            parameters: [{ parameterId: "entities", queries }],
          }) satisfies OnshapeFeature;
        const [a, b] = ["a", "b"].map((nodeId) => ({ nodeId, queryString: "" }));
        const picked = [
          ...base,
          withPicks([
            { ...a, deterministicIds: ["JHB"] },
            { ...b, deterministicIds: ["JHC"] },
          ]),
        ];
        world.onshape.losesIds = true;
        world.onshape.edit(picked);
        yield* world.import();
        // Both edits leave the ids' field out, and nothing knows the ids yet.
        yield* world.update(1, update(withPicks([{ ...a }])));
        yield* world.update(2, update(withPicks([{ ...b }])));
        yield* world.update(3, update(withPicks([{ ...a }])));
        const kept = ({ workingFeatures }: { workingFeatures: ReadonlyArray<OnshapeFeature> }) =>
          JSON.stringify(workingFeatures.at(-1)).match(/"nodeId":"(.)"/)?.[1];
        expect(kept(yield* world.version(2))).toBe("a");
        expect(kept(yield* world.version(3))).toBe("b");
        const [before] = yield* world.history;
        expect(before).toMatchObject({ undoTo: 1, redoTo: 3 });
        world.onshape.losesIds = false;
        world.onshape.edit(picked);
        yield* world.sync();
        const { contentId, undoTo, redoTo } = before!;
        expect((yield* world.history)[0]).toMatchObject({ contentId, undoTo, redoTo });
      }),
    );

    it.effect("tell a cleared pick from one that only lost its query", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const pick = (queryString: string, deterministicIds: string[]): OnshapeFeature => ({
          ...added("Pick"),
          parameters: [
            { parameterId: "entities", queries: [{ nodeId: "a", queryString, deterministicIds }] },
          ],
        });
        world.onshape.edit([...base, pick("query=qEverything();", ["JHB"])]);
        yield* world.import();
        yield* world.update(1, update(pick("", ["JHB"])));
        yield* world.update(2, update(pick("", [])));
        expect((yield* world.version(2)).workingFeatures.at(-1)).toEqual(pick("", ["JHB"]));
        expect((yield* world.version(3)).workingFeatures.at(-1)).toEqual(pick("", []));
      }),
    );

    it.effect("come back when an edit left their field out altogether", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([...base, picking("Picked", "JHB")]);
        yield* world.import();
        const bare: OnshapeFeature = JSON.parse(
          JSON.stringify(renamed(picking("Picked", "JHB"), "Mine"), (key, value) =>
            key === "deterministicIds" ? undefined : value,
          ),
        );
        yield* world.editWorking((features) => [...features.slice(0, -1), bare]);
        const expected = renamed(picking("Picked", "JHB"), "Mine");
        expect((yield* world.draft).operations).toEqual([update(expected)]);
      }),
    );

    it.effect("follow a pick that moved, and survive a feature being written again", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const pick = (node: string, ids: string[]) => ({
          nodeId: node,
          queryString: "",
          deterministicIds: ids,
        });
        const two = (queries: ReadonlyArray<ReturnType<typeof pick>>): OnshapeFeature => ({
          ...added("Two"),
          parameters: [{ parameterId: "entities", queries }],
        });
        const [a, b] = [pick("a", ["JHB"]), pick("b", ["JHC"])];
        world.onshape.losesIds = true;
        world.onshape.edit([...base, two([a, b])]);
        yield* world.import();
        yield* world.update(1, update(two([{ ...b, deterministicIds: [] }])));
        // Onshape writes the feature again: the same picks, with new nodes.
        world.onshape.losesIds = false;
        world.onshape.edit([
          ...base,
          two([
            { ...a, nodeId: "a2" },
            { ...b, nodeId: "b2" },
          ]),
        ]);
        yield* world.sync();
        const draft = yield* world.draft;
        expect(draft.baseFeatures.at(-1)).toEqual(two([a, b]));
        expect(draft.operations).toEqual([update(two([b]))]);

        // Without ids again, and written once more. Nobody edited anything, so nothing is an edit.
        yield* world.sync(draft.revision);
        world.onshape.losesIds = true;
        world.onshape.edit([
          ...base,
          two([
            { ...a, nodeId: "a3" },
            { ...b, nodeId: "b3" },
          ]),
        ]);
        yield* world.sync();
        expect((yield* world.draft).operations).toEqual([]);
        world.onshape.edit([variable]);
        yield* world.sync();
        expect((yield* world.draft).baseFeatures).toEqual([variable]);
      }),
    );

    it.effect("are never taken from another Part Studio", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([...base, picking("Picked", "JHB")]);
        yield* world.import();
        world.onshape.losesIds = true;
        const url = URL.replace(DOCUMENT, "f".repeat(24));
        yield* world.mirror.importPartStudio({ threadId, url });
        const { baseFeatures } = yield* world.draft;
        expect(baseFeatures.at(-1)).toEqual(withoutIds(picking("Picked", "JHB")));
      }),
    );

    it.effect("are no operation beside a query, but are saved as they were written", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const changed: OnshapeFeature = JSON.parse(
          JSON.stringify(fillet, (key, value) =>
            key === "deterministicIds" ? ["OTHER"] : key === "nodeId" ? "new" : value,
          ),
        );
        expect(changed).not.toEqual(fillet);
        yield* world.update(1, update(changed));
        expect((yield* world.draft).operations).toEqual([]);
        const [now, first] = yield* world.history;
        expect(now?.contentId).toBe(first?.contentId);
        expect((yield* world.version(2)).workingFeatures[3]).toEqual(changed);
      }),
    );

    it.effect("still count when someone picks another edge by its id", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.edit([...base, picking("Picked", "JHB")]);
        yield* world.import();
        yield* world.update(1, update(picking("Picked", "JHF")));
        expect((yield* world.draft).operations).toEqual([update(picking("Picked", "JHF"))]);
        world.onshape.edit([variable]);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
        // The same when the other edge was picked in Onshape.
        world.onshape.edit([...base, picking("Picked", "JHJ")]);
        expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
      }),
    );
  });

  describe("two editors", () => {
    it.effect("lets one of two writers with the same revision through", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const results = yield* Effect.all(
          [
            Effect.exit(world.update(1, update(renamed(extrude, "First")))),
            Effect.exit(world.update(1, update(renamed(extrude, "Second")))),
          ],
          { concurrency: "unbounded" },
        );
        expect(results.map((result) => result._tag).toSorted()).toEqual(["Failure", "Success"]);
        expect((yield* world.draft).revision).toBe(2);
      }),
    );

    it.effect("fails an app edit made before it saw a direct edit", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.editWorking((features) =>
          features.map((feature) =>
            feature.name === "Fillet 1" ? renamed(feature, "Agent") : feature,
          ),
        );
        expect(yield* Effect.flip(world.update(1, update(renamed(extrude, "App"))))).toEqual(
          requestError("draft-changed"),
        );
        const draft = yield* world.draft;
        yield* world.update(draft.revision, update(renamed(extrude, "App")));
        expect(names((yield* world.draft).workingFeatures)).toEqual([
          "#height",
          "Sketch 1",
          "App",
          "Agent",
        ]);
        expect(yield* world.keptAside).toEqual([]);
      }),
    );

    it.effect("notices an agent saving over an edit it never saw, and keeps both", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const seenByAgent = yield* world.readWorking;
        yield* world.update(1, update(renamed(extrude, "App")));
        const stale = JSON.stringify({
          ...seenByAgent,
          features: seenByAgent.features.map((feature) =>
            feature.name === "Fillet 1" ? renamed(feature, "Agent") : feature,
          ),
        });
        yield* world.fs.writeFileString(world.workingPath, stale);

        const draft = yield* world.draft;
        expect(names(draft.workingFeatures)).toContain("App");
        expect(draft.workingFilesProblem).toMatch(/features\.rejected-/);
        expect(yield* world.keptAside).toEqual([stale]);
        expect(names((yield* world.readWorking).features)).toContain("App");

        // Making the edit again and deleting the kept file clears it.
        const workingDirectory = world.path.dirname(world.workingPath);
        for (const name of yield* world.fs.readDirectory(workingDirectory)) {
          if (name !== "features.json")
            yield* world.fs.remove(world.path.join(workingDirectory, name));
        }
        expect((yield* world.draft).workingFilesProblem).toBeNull();
      }),
    );

    it.effect("does not tell anyone to put the edits to a dropped part into the next one", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.fs.writeFileString(world.workingPath, "{ not JSON");
        const { revision } = yield* world.draft;
        yield* world.startPart(revision);
        const { workingFilesProblem } = yield* world.draft;
        expect(yield* world.keptAside).toEqual(["{ not JSON"]);
        expect(workingFilesProblem).toMatch(/features\.rejected-/);
        expect(workingFilesProblem).toMatch(
          /If they are for the part that is open now, make them again/,
        );
        expect(workingFilesProblem).toMatch(/leave both files alone/);
      }),
    );

    it.effect("notices the second of two direct saves made from the same revision", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const seen = yield* world.readWorking;
        const save = (name: string) =>
          JSON.stringify({ ...seen, features: [...seen.features, added(name)] });
        yield* world.fs.writeFileString(world.workingPath, save("First"));
        yield* world.draft;
        yield* world.fs.writeFileString(world.workingPath, save("Second"));
        const draft = yield* world.draft;
        expect(names(draft.workingFeatures)).toContain("First");
        expect(draft.workingFilesProblem).toMatch(/features\.rejected-/);
        expect(yield* world.keptAside).toEqual([save("Second")]);
      }),
    );

    it.effect("keeps a stale save even when it repeats the text that was replaced", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const old = yield* world.fs.readFileString(world.workingPath);
        yield* world.update(1, update(renamed(extrude, "App")));
        yield* world.fs.writeFileString(world.workingPath, old);
        expect((yield* world.draft).workingFilesProblem).not.toBeNull();
        expect(yield* world.keptAside).toEqual([old]);
      }),
    );

    it.effect("keeps that stale save when putting the working file right fails at any step", () =>
      Effect.gen(function* () {
        const steps = Array.from({ length: 14 }, (_, index) => index + 1);
        // The step fails once and the app saves in the same call, or the disk stays full.
        const cases = steps.flatMap((failing) => [
          { failing, thenSaves: true },
          { failing, thenSaves: false },
        ]);
        const finishes = yield* Effect.forEach(cases, ({ failing, thenSaves }) =>
          Effect.gen(function* () {
            const world = yield* makeWorld;
            yield* world.import();
            const old = yield* world.fs.readFileString(world.workingPath);
            yield* world.update(1, update(renamed(extrude, "App")));
            yield* world.fs.writeFileString(world.workingPath, old);
            world.disk.steps = 0;
            world.disk.fails = (step) => (thenSaves ? step === failing : step >= failing);
            if (thenSaves) yield* Effect.exit(world.update(2, update(renamed(fillet, "Next"))));
            else yield* world.draft;
            const finished = world.disk.steps < failing;
            world.disk.fails = () => false;
            const restarted = yield* world.restart;
            const draft = yield* restarted.readDraft({ threadId });
            expect(names(draft.workingFeatures), `step ${failing}`).toContain("App");
            expect(draft.workingFilesProblem, `step ${failing}`).toMatch(/features\.rejected-/);
            expect(yield* world.keptAside, `step ${failing}`).toEqual([old]);
            return finished;
          }),
        );
        // The last run got through, so every step before it had its turn to fail.
        expect(finishes.at(-1)).toBe(true);
      }),
    );

    it.effect("keeps an agent's invalid save when the app edits the draft", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.fs.writeFileString(world.workingPath, "{ half an edit");
        yield* world.update(1, update(renamed(extrude, "App")));
        const draft = yield* world.draft;
        expect(names(draft.workingFeatures)).toContain("App");
        expect(draft.workingFilesProblem).not.toBeNull();
        expect(yield* world.keptAside).toEqual(["{ half an edit"]);
      }),
    );
  });

  describe("an agent's save that lands while the app is saving", () => {
    it.effect.each(["local-copy.json", "next-working.json", "displaced-working.json"])(
      "is kept (just before %s is written)",
      (moment) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.import();
          const seen = yield* world.readWorking;
          const save = JSON.stringify({ ...seen, features: [...seen.features, added("Agent")] });
          let landed = false;
          world.disk.before = (target) =>
            Effect.suspend(() => {
              if (landed || !target.endsWith(moment)) return Effect.void;
              landed = true;
              return world.fs.writeFileString(world.workingPath, save).pipe(Effect.orDie);
            });
          yield* world.update(1, update(renamed(extrude, "App")));
          expect(landed).toBe(true);
          const draft = yield* world.draft;
          expect(names(draft.workingFeatures)).toContain("App");
          expect(draft.workingFilesProblem).toMatch(/features\.rejected-/);
          expect(yield* world.keptAside).toEqual([save]);
        }),
    );
  });

  describe("direct edits", () => {
    it.effect("takes them into the draft once", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.editWorking((features) => [...features.slice(0, 3), added("New")]);
        const draft = yield* world.draft;
        expect(draft.revision).toBe(2);
        expect(draft.operations.map((operation) => operation._tag)).toEqual([
          "add-feature",
          "delete-feature",
        ]);
        expect(yield* world.draft).toEqual(draft);
        expect(yield* world.readWorking).toEqual({ revision: 2, features: draft.workingFeatures });
        const restarted = yield* world.restart;
        expect(yield* restarted.readDraft({ threadId })).toEqual(draft);
      }),
    );

    it.effect("explains what is wrong and keeps the last valid draft", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Good")));
        const good = yield* world.draft;
        const { name: _name, ...unnamed } = fillet;
        const file = (features: unknown) => JSON.stringify({ revision: 2, features });
        for (const [text, reason] of [
          ["", /not valid JSON/],
          [`{\n  "revision": 2,\n  "features": [,]\n}`, /not valid JSON.*Line 3:/s],
          ["[]", /revision/],
          [JSON.stringify({ features: base }), /revision/],
          [file({}), /features/],
          [JSON.stringify({ revision: 2, features: base, newFeatures: [] }), /newFeatures/],
          [file([variable, sketch, extrude, unnamed]), /\["features"\]\[3\]\["name"\]/],
          [file([variable, sketch, extrude, renamed(extrude, "Copy")]), /share the id/],
          [file([sketch, variable, extrude, fillet]), /order/],
          // The card would show one of the two, and the other would be sent.
          [file([variable, sketch, twice(extrude), fillet]), /more than once/],
          // The sketch on Onshape's Top plane would move onto this one.
          [file([{ ...added("Tooling plane"), featureId: "Top" }, ...base]), /id Top/],
        ] as const) {
          yield* world.fs.writeFileString(world.workingPath, text);
          const draft = yield* world.draft;
          expect(draft.workingFilesProblem, text.slice(0, 80)).toMatch(reason);
          expect({ ...draft, workingFilesProblem: null }).toEqual(good);
          expect(yield* world.fs.readFileString(world.workingPath)).toBe(text);
        }
        yield* world.fs.writeFileString(world.workingPath, file([variable, sketch]));
        const fixed = yield* world.draft;
        expect(fixed.workingFilesProblem).toBeNull();
        expect(names(fixed.workingFeatures)).toEqual(["#height", "Sketch 1"]);
      }),
    );

    it.effect("lets go of a feature with a built-in id that an older version accepted", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.editWorking((features) => [...features, added("Tooling")]);
        yield* world.draft;
        const stored = world.path.join(world.directory, "..", "local-copy.json");
        for (const file of [stored, world.workingPath]) {
          const text = yield* world.fs.readFileString(file);
          const older = text.replace(/"featureId":(\s*)"Tooling"/, '"featureId":$1"Top"');
          expect(older).not.toBe(text);
          yield* world.fs.writeFileString(file, older);
        }
        const draft = yield* world.draft;
        expect(draft.workingFeatures.at(-1)?.featureId).toBe("Top");
        expect(draft.workingFilesProblem).toBeNull();
        yield* world.update(draft.revision, { _tag: "delete-feature", featureId: id("Top") });
        const fixed = yield* world.draft;
        expect(fixed.workingFeatures).toHaveLength(base.length);
        expect(fixed.workingFilesProblem).toBeNull();
      }),
    );

    it.effect("refuses a file that is not UTF-8, and keeps its bytes", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Bore Ø10")));
        const good = yield* world.draft;
        const text = yield* world.fs.readFileString(world.workingPath);
        const latin1 = Buffer.from(text.replace("Fillet 1", "Agent"), "latin1");
        yield* world.fs.writeFile(world.workingPath, latin1);
        const draft = yield* world.draft;
        expect(draft.workingFilesProblem).toMatch(/UTF-8/);
        expect({ ...draft, workingFilesProblem: null }).toEqual(good);
        yield* world.update(2, update(renamed(sketch, "App")));
        const working = world.path.dirname(world.workingPath);
        const kept = (yield* world.fs.readDirectory(working)).find((name) =>
          name.includes("rejected"),
        );
        const bytes = yield* world.fs.readFile(world.path.join(working, kept ?? "nothing kept"));
        expect(Buffer.from(bytes).equals(latin1)).toBe(true);
      }),
    );

    it.effect("puts the base right even while the working file is invalid", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const baseFile = world.path.join(world.directory, "base", "features.json");
        const text = yield* world.fs.readFileString(baseFile);
        yield* world.fs.writeFileString(baseFile, "edited by mistake");
        yield* world.fs.writeFileString(world.workingPath, "{ half an edit");
        expect((yield* world.draft).workingFilesProblem).toMatch(/not valid JSON/);
        expect(yield* world.fs.readFileString(baseFile)).toBe(text);
        expect(yield* world.fs.readFileString(world.workingPath)).toBe("{ half an edit");
      }),
    );

    it.effect("puts back a deleted working file and ignores edits to the base", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        yield* world.fs.remove(world.workingPath);
        yield* world.fs.writeFileString(
          world.path.join(world.directory, "base", "features.json"),
          "gone",
        );
        expect(yield* world.draft).toEqual(before);
        expect(names((yield* world.readWorking).features)).toContain("Mine");
      }),
    );
  });

  describe("history", () => {
    it.effect("lists who saved each revision and gives every version back", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "App")));
        yield* world.editWorking((features) => features.slice(0, 3));
        yield* world.draft;
        yield* world.mirror.updateDraft(
          { threadId, revision: 3, operations: [update(extrude)] },
          "agent",
        );
        yield* world.update(4, {
          _tag: "add-feature",
          feature: Object.fromEntries(Object.entries(fillet).toReversed()) as OnshapeFeature,
          afterFeatureId: extrude.featureId,
        });

        const history = yield* world.history;
        expect(history.map(({ revision, author }) => `${revision} ${author}`)).toEqual([
          "5 user",
          "4 agent",
          "3 files",
          "2 user",
          "1 user",
        ]);
        // Back to where it began, though with its keys in another order.
        expect(history[0]?.contentId).toBe(history[4]?.contentId);
        expect(new Set(history.map((version) => version.contentId)).size).toBe(4);
        expect((yield* world.version(1)).workingFeatures).toEqual(base);
        expect(names((yield* world.version(3)).workingFeatures)).toEqual([
          "#height",
          "Sketch 1",
          "App",
        ]);
        expect(yield* Effect.flip(world.version(9))).toEqual(requestError("unknown-version"));
      }),
    );

    it.effect("starts over at a sync, survives a failed one, and follows kept edits", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const revisions = Effect.map(world.history, (all) => all.map(({ revision }) => revision));
        world.onshape.edit(base);
        yield* world.sync();
        expect(yield* revisions).toEqual([3, 2, 1]);
        world.onshape.edit([variable]);
        yield* Effect.flip(world.sync());
        expect(yield* revisions).toEqual([3, 2, 1]);
        yield* world.sync(3);
        expect(yield* revisions).toEqual([4]);
        expect((yield* world.version(4)).workingFeatures).toEqual([variable]);
        expect(yield* Effect.flip(world.version(2))).toEqual(requestError("unknown-version"));
      }),
    );

    it.effect("keeps redo when a sync brings no change to the feature list", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Undone")));
        yield* world.update(2, update(extrude));
        yield* world.sync();
        world.onshape.edit(base);
        yield* world.sync();
        expect((yield* world.history).map(({ revision }) => revision)).toEqual([4, 3, 2, 1]);
        expect(names((yield* world.version(2)).workingFeatures)).toContain("Undone");
      }),
    );

    it.effect("knows where undo and redo lead, however often they are used", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const extrudeName = Effect.map(world.draft, (draft) => draft.workingFeatures[2]?.name);
        const step = (direction: "undoTo" | "redoTo") =>
          Effect.gen(function* () {
            const [current] = yield* world.history;
            const target = current?.[direction] ?? null;
            if (current === undefined || target === null) return null;
            const { workingFeatures } = yield* world.version(target);
            const feature = workingFeatures[2] ?? extrude;
            yield* world.update(current.revision, update(feature));
            return feature.name;
          });
        const edit = (name: string) =>
          Effect.flatMap(world.draft, ({ revision }) =>
            world.update(revision, update(renamed(extrude, name))),
          );
        for (const name of ["A", "B", "C"]) yield* edit(name);
        expect(yield* step("redoTo")).toBeNull();
        const seen = yield* Effect.forEach(
          [
            "undoTo",
            "undoTo",
            "redoTo",
            "undoTo",
            "undoTo",
            "undoTo",
            "redoTo",
            "redoTo",
            "redoTo",
            "redoTo",
          ] as const,
          step,
        );
        expect(seen).toEqual(["B", "A", "B", "A", "Extrude 1", null, "A", "B", "C", null]);

        // Saving the same thing again, or a sync that brings nothing, leaves both where they were.
        yield* step("undoTo");
        yield* edit("B");
        world.onshape.edit(base);
        yield* world.sync();
        expect(yield* step("redoTo")).toBe("C");
        // A new edit is the end of redo.
        yield* step("undoTo");
        yield* edit("D");
        expect(yield* step("redoTo")).toBeNull();
        expect(yield* step("undoTo")).toBe("B");
        expect(yield* extrudeName).toBe("B");
      }),
    );

    it.effect("never undoes forwards or past a trimmed version", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        const edits = 30;
        for (let n = 1; n <= edits; n += 1)
          yield* world.update(n, update(renamed(extrude, `Edit ${n}`)));
        let last = edits;
        for (;;) {
          const [current] = yield* world.history;
          if (current === undefined || current.undoTo === null) break;
          const { workingFeatures } = yield* world.version(current.undoTo);
          const name = workingFeatures[2]?.name ?? "";
          expect(name).toBe(`Edit ${last - 1}`);
          last -= 1;
          yield* world.update(current.revision, update(workingFeatures[2] ?? extrude));
        }
        // The early edits were trimmed to make room, so undo ends there and the synced copy stays listed.
        expect(last).toBeGreaterThan(1);
        expect((yield* world.history).at(-1)?.revision).toBe(1);
      }),
    );

    it.effect("reports no redo to a version that was trimmed", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "A")));
        yield* world.update(2, update(extrude));
        expect((yield* world.history)[0]).toMatchObject({ undoTo: null, redoTo: 2 });
        // The same content again and again keeps the pointer, until its target is gone.
        for (let revision = 3; revision <= 51; revision += 1)
          yield* world.update(revision, update(extrude));
        const history = yield* world.history;
        expect(history.some(({ revision }) => revision === 2)).toBe(false);
        expect(history[0]).toMatchObject({ undoTo: null, redoTo: null });
      }),
    );

    it.effect("drops old versions but never the synced one", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        for (let revision = 1; revision <= 60; revision += 1)
          yield* world.update(revision, update(renamed(extrude, `Edit ${revision}`)));
        const history = yield* world.history;
        expect(history).toHaveLength(50);
        expect(history.slice(-2).map(({ revision }) => revision)).toEqual([13, 1]);
        expect((yield* world.version(1)).workingFeatures).toEqual(base);
        const versions = world.path.join(world.path.dirname(world.directory), "versions");
        expect(yield* world.fs.readDirectory(versions)).toHaveLength(50);
      }),
    );
  });

  describe("operations", () => {
    it.effect("give the working list when run on the base in order", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        for (const working of [
          [],
          [added("A"), added("B"), ...base],
          [variable, added("A"), added("B"), renamed(extrude, "Changed"), added("C")],
          [added("A"), fillet],
          [renamed(variable, "x"), sketch, extrude, renamed(fillet, "y"), added("A")],
        ]) {
          yield* world.import(
            (yield* Effect.option(world.draft)).pipe(Option.getOrUndefined)?.revision,
          );
          yield* world.editWorking(() => working);
          const { operations, workingFeatures, revision: edited } = yield* world.draft;
          expect(workingFeatures).toEqual(working);
          yield* world.sync(edited);
          const { revision } = yield* world.draft;
          yield* world.update(revision, ...operations);
          expect((yield* world.draft).workingFeatures).toEqual(working);
        }
      }),
    );

    it.effect("apply all or none", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        expect(yield* Effect.flip(world.update(0))).toEqual(requestError("no-local-copy"));
        yield* world.import();
        const before = yield* world.draft;
        const good = update(renamed(extrude, "Half"));
        for (const [bad, reason] of [
          [update(added("missing")), "unknown-feature"],
          [{ _tag: "delete-feature", featureId: id("missing") }, "unknown-feature"],
          [
            { _tag: "add-feature", feature: added("A"), afterFeatureId: id("missing") },
            "unknown-feature",
          ],
          [{ _tag: "add-feature", feature: extrude, afterFeatureId: null }, "invalid-edit"],
        ] as const) {
          expect(yield* Effect.flip(world.update(1, good, bad))).toEqual(requestError(reason));
        }
        // Deleting a feature and adding it back elsewhere is a reorder, which Apply cannot send.
        expect(
          yield* Effect.flip(
            world.update(
              1,
              { _tag: "delete-feature", featureId: fillet.featureId },
              { _tag: "add-feature", feature: fillet, afterFeatureId: null },
            ),
          ),
        ).toEqual(requestError("invalid-edit"));
        expect(yield* world.draft).toEqual(before);
      }),
    );
  });

  describe("crashes and full disks", () => {
    // Each scenario runs once to count its disk steps, then once per step with that step failing.
    // `crash` also fails every later step, as if the process had died there.
    const scenarios = {
      import: (world: Effect.Success<typeof makeWorld>) => Effect.exit(world.import(2)),
      update: (world: Effect.Success<typeof makeWorld>) =>
        Effect.exit(world.update(2, update(renamed(fillet, "New")))),
      sync: (world: Effect.Success<typeof makeWorld>) => Effect.exit(world.sync(2)),
      "direct edit": (world: Effect.Success<typeof makeWorld>) =>
        world
          .editWorking((features) => [...features, added("New")])
          .pipe(Effect.andThen(Effect.exit(world.draft))),
    };
    const prepare = Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      yield* world.update(1, update(renamed(extrude, "Mine")));
      world.onshape.edit([variable, sketch, renamed(extrude, "Theirs"), fillet]);
      world.disk.steps = 0;
      return world;
    });
    /** Everything the draft says, except when it was synced. */
    const settled = (mirror: CadMirror.CadMirror["Service"]) =>
      mirror.readDraft({ threadId }).pipe(
        Effect.map((draft) => ({
          ...draft,
          manifest: { ...draft.manifest, syncedAt: "", mainAt: "" },
        })),
      );

    const cases = Object.entries(scenarios).flatMap(([name, run]) =>
      ["crash", "one failure"].map((mode) => ({ name, mode, run })),
    );
    it.effect.each(cases)("$name: every step can fail ($mode)", ({ name, mode, run }) =>
      Effect.gen(function* () {
        const clean = yield* prepare;
        const old = yield* settled(clean.mirror);
        clean.disk.steps = 0;
        yield* run(clean);
        const steps = clean.disk.steps;
        const next = yield* settled(clean.mirror);
        expect(next).not.toEqual(old);
        expect(steps).toBeGreaterThan(3);

        const failAt = Effect.fnUntraced(function* (failing: number) {
          const world = yield* prepare;
          world.disk.fails = (step) => (mode === "crash" ? step >= failing : step === failing);
          const result = yield* run(world);
          const label = `${name}, ${mode} at step ${failing}`;
          const whileFull = yield* settled(world.mirror);
          expect([old, next], label).toContainEqual({
            ...whileFull,
            workingFilesProblem: null,
          });

          world.disk.fails = () => false;
          const restarted = yield* world.restart;
          const after = yield* settled(restarted);
          // A direct edit was already on disk before anything could fail, so it must survive.
          expect(name === "direct edit" ? [next] : [old, next], label).toContainEqual(after);
          // A reported success is a promise.
          if (result._tag === "Success" && name !== "direct edit")
            expect(after, label).toEqual(next);
          expect((yield* world.readWorking).features, label).toEqual(after.workingFeatures);
          const history = yield* restarted.readHistory({ threadId });
          expect(history[0]?.revision, label).toBe(after.revision);
          for (const { revision } of history) {
            const version = yield* restarted.readDraftVersion({ threadId, revision });
            if (revision === after.revision)
              expect(version.workingFeatures, label).toEqual(after.workingFeatures);
          }
          expect(yield* world.keptAside, label).toEqual([]);
          const baseFile = yield* world.fs.readFileString(
            world.path.join(world.directory, "base", "features.json"),
          );
          expect(JSON.parse(baseFile).features, label).toEqual(after.baseFeatures);
        });
        yield* Effect.forEach(
          Array.from({ length: steps }, (_, index) => index + 1),
          failAt,
          { concurrency: 8, discard: true },
        );
      }),
    );

    it.effect(
      "Y3 Y6 a sync brings back the shape of a copy that has another's, and only then",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.import();
          const { source } = (yield* world.draft).manifest!;
          const storedAt = world.mirror.status({ threadId }).pipe(
            Stream.runHead,
            Effect.map((status) => Option.getOrThrow(status).copy?.shapeStoredAt),
          );
          const before = yield* storedAt;
          expect(before).not.toBeNull();
          // As after an import of another tab that ended between its shape and its copy.
          world.models.stored.base = {
            ...source,
            elementId: OnshapeElementId.make("f".repeat(24)),
          };
          yield* world.update(1, update(renamed(extrude, "Mine")));
          yield* world.mirror.sync({ threadId });
          // Whoever asked in between was told that there is none, and may not have seen why.
          const after = yield* storedAt;
          expect(after).not.toBeNull();
          expect(after).not.toBe(before);
          expect(world.models.saves).toHaveLength(2);
          expect(source).toMatchObject(world.models.stored.base!);
          expect(names((yield* world.draft).workingFeatures)).toContain("Mine");
          yield* world.mirror.sync({ threadId });
          expect(world.models.saves).toHaveLength(2);
          expect(yield* storedAt).toBe(after);
        }),
    );

    it.effect("a first import that dies leaves no copy", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.disk.fails = (step) => step >= 3;
        expect(yield* Effect.flip(world.import())).toEqual(requestError("storage-failed"));
        world.disk.fails = () => false;
        const restarted = yield* world.restart;
        expect(yield* Effect.flip(restarted.readDraft({ threadId }))).toEqual(
          requestError("no-local-copy"),
        );
      }),
    );

    it.effect("a read that fails once is not mistaken for a damaged copy", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const before = yield* world.draft;
        world.onshape.calls.length = 0;
        world.disk.failsToRead = (target) => target.endsWith("local-copy.json");
        expect(yield* Effect.flip(world.import(2))).toEqual(requestError("storage-failed"));
        world.disk.failsToRead = () => false;
        expect(world.onshape.calls).toEqual([]);
        expect(yield* world.draft).toEqual(before);
      }),
    );

    it.effect("a damaged copy is reported, and replaced only on request", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.import();
        yield* world.update(1, update(renamed(extrude, "Mine")));
        const stored = world.path.join(world.path.dirname(world.directory), "local-copy.json");
        yield* world.fs.writeFileString(stored, "{");
        expect(yield* Effect.flip(world.draft)).toEqual(requestError("storage-failed"));
        expect(yield* Effect.flip(world.sync(2))).toEqual(requestError("storage-failed"));
        expect(yield* Effect.flip(world.import())).toEqual(requestError("storage-failed"));
        expect(names((yield* world.readWorking).features)).toContain("Mine");
        yield* world.import(2);
        const draft = yield* world.draft;
        expect(draft.operations).toEqual([]);
        expect(draft.revision).toBeGreaterThan(2);
      }),
    );
  });

  it.effect("a sync asks before it drops what was undone, and only when it would", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      yield* world.update(1, update(renamed(extrude, "Mine")));
      yield* world.update(2, update(extrude));
      const undone = yield* world.history;
      expect((yield* world.draft).operations).toEqual([]);

      // Main has the same features, so nothing is dropped, whether the user agreed or not.
      world.onshape.edit(base);
      yield* world.sync();
      const { revision } = yield* world.draft;
      world.onshape.edit(base);
      yield* world.sync(revision);
      const kept = yield* world.history;
      expect(kept.map(({ contentId }) => contentId)).toEqual(
        expect.arrayContaining(undone.map(({ contentId }) => contentId)),
      );

      world.onshape.edit([variable, sketch, renamed(extrude, "Theirs"), fillet]);
      expect(yield* Effect.flip(world.sync())).toEqual(requestError("draft-has-edits"));
      expect(yield* world.history).toEqual(kept);
      yield* world.sync((yield* world.draft).revision);
      expect(names((yield* world.draft).baseFeatures)).toContain("Theirs");
      expect(yield* world.history).toHaveLength(1);
    }),
  );

  it.effect.each([
    ["with a new feature", (features: unknown[]) => [...features, added("Late")]],
    ["as the file was before", (features: unknown[]) => features],
  ] as const)("keeps a save that lands while the working file is written, %s", ([, change]) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      const target = world.path.join(world.directory, "working", "features.json");
      const old = yield* world.fs.readFileString(target);
      const { revision, features } = JSON.parse(old);
      const late = `${JSON.stringify({ revision, features: change(features) }, null, 2)}\n`;
      // The old file is out of the way and the new one is not there yet, which lasts for an instant.
      let isSaved = false;
      world.disk.before = (to) =>
        Effect.gen(function* () {
          if (isSaved || to !== target || (yield* world.fs.exists(target))) return;
          isSaved = true;
          yield* world.fs.writeFileString(target, late);
        }).pipe(Effect.orDie);
      yield* world.update(1, update(renamed(extrude, "Mine")));
      expect(isSaved).toBe(true);
      expect(yield* world.keptAside).toEqual([late]);
      const draft = yield* world.draft;
      expect(names(draft.workingFeatures)).toContain("Mine");
      expect(draft.workingFilesProblem).toContain("are not in the draft");
      expect(yield* world.fs.readFileString(target)).toContain("Mine");
    }),
  );

  it.effect("keeps a save of the older text after a crash right behind the last step", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      const target = world.path.join(world.directory, "working", "features.json");
      const old = yield* world.fs.readFileString(target);
      // The new file is in place, and whatever comes after that no longer happens.
      world.disk.before = () =>
        Effect.gen(function* () {
          const now = yield* world.fs.readFileString(target).pipe(Effect.orElseSucceed(() => old));
          if (now !== old) world.disk.fails = () => true;
        });
      yield* Effect.exit(world.update(1, update(renamed(extrude, "Mine"))));
      world.disk.before = () => Effect.void;
      world.disk.fails = () => false;
      // As most editors save: a new file takes the place of the one that is there.
      yield* world.fs.writeFileString(`${target}.tmp`, old);
      yield* world.fs.rename(`${target}.tmp`, target);
      const restarted = yield* world.restart;
      const draft = yield* restarted.readDraft({ threadId });
      expect(names(draft.workingFeatures)).toContain("Mine");
      expect(yield* world.keptAside).toEqual([old]);
      expect(draft.workingFilesProblem).toContain("are not in the draft");
    }),
  );

  const milestonesIn = (mirror: CadMirror.CadMirror["Service"]) =>
    mirror.milestones({ threadId }).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
  const addFeature = Effect.fn("addFeature")(function* (
    mirror: CadMirror.CadMirror["Service"],
    featureId: string,
  ) {
    const { revision } = yield* mirror.readDraft({ threadId });
    return yield* mirror.updateDraft(
      {
        threadId,
        revision,
        operations: [{ _tag: "add-feature", feature: added(featureId), afterFeatureId: null }],
      },
      "agent",
    );
  });
  const namesIn = (features: ReadonlyArray<OnshapeFeature>) => features.map(({ name }) => name);

  it.effect("G1 G8 G10 goes back to a milestone, keeps the present once, and undo leads back", () =>
    Effect.gen(function* () {
      const { mirror, import: importMain } = yield* makeWorld;
      yield* importMain();
      const { revision } = yield* addFeature(mirror, "First");
      const first = yield* mirror.saveMilestone(
        { threadId, revision, name: "Rough shape" },
        "agent",
      );
      const present = yield* addFeature(mirror, "Second");
      const before = yield* mirror.readDraft({ threadId });

      const { milestoneId } = first;
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision: present.revision });
      const back = yield* mirror.readDraft({ threadId });
      expect(namesIn(back.workingFeatures)).toEqual(["First", ...namesIn(base)]);
      const [, automatic, ...more] = yield* milestonesIn(mirror);
      expect(more).toEqual([]);
      expect(automatic).toMatchObject({ name: null, author: "user", canRestore: true });
      // It was the version just before, so this was an undo, and redo leads to the present.
      const [undone] = yield* mirror.readHistory({ threadId });
      expect(undone?.redoTo).toBe(present.revision);

      // Both drafts have a milestone now, so going to and fro adds none.
      yield* mirror.restoreMilestone({
        threadId,
        milestoneId: automatic!.milestoneId,
        revision: back.revision,
      });
      const again = yield* mirror.readDraft({ threadId });
      expect(again.workingFeatures).toEqual(before.workingFeatures);
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision: again.revision });
      expect(yield* milestonesIn(mirror)).toHaveLength(2);

      yield* addFeature(mirror, "Third");
      const later = yield* addFeature(mirror, "Fourth");
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision: later.revision });
      const [newest] = yield* mirror.readHistory({ threadId });
      expect(newest?.undoTo).toBe(later.revision);
      expect(yield* milestonesIn(mirror)).toHaveLength(3);
    }),
  );

  // Failures these guard against: the state before a message lacks the user's own edits, or has the
  // agent's; there are two for one message, or one for a message that is still waiting; an edit in
  // the working files is missed; a restart, a full disk or a sync loses the way back or the edit.
  const before = (message: string) => ({
    threadId,
    milestoneId: Milestones.requestStateId(MessageId.make(message)),
  });

  // Restore points from the same message must not overwrite each other. Confirmed discards
  // apply to the whole revision, never just a shared row or the part on screen.
  it.effect.each(["sync", "open", "restore"] as const)(
    "document drafts: %s covers the right tabs",
    (how) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { mirror, request } = world;
        world.onshape.table = SIZES;
        yield* world.import();
        request.now = MessageId.make("both");
        const revision = (yield* world.draft).revision;
        const changed = yield* mirror.updateDraft(
          { threadId, revision, operations: [update(renamed(sketch, "Left"))] },
          "agent",
        );
        const shared = yield* world.setValues(changed.revision, change("width", "65 mm"));
        const pick = (url: string, revision: number) =>
          mirror.importPartStudio(
            { threadId, url },
            { revision, during: (replace) => replace, picked: true },
          );
        const picked = yield* pick(URL.replace(ELEMENT, OTHER_TAB), shared.revision);
        const last = yield* mirror.updateDraft(
          { threadId, revision: picked, operations: [update(renamed(sketch, "Right"))] },
          "agent",
        );
        if (how === "restore") {
          const here = Option.getOrThrow(yield* mirror.requests({ threadId }).pipe(Stream.runHead));
          const back = yield* pick(URL, last.revision);
          const there = Option.getOrThrow(
            yield* mirror.requests({ threadId }).pipe(Stream.runHead),
          );
          expect(there).toHaveLength(1);
          expect(there[0]?.before.milestoneId).not.toEqual(here[0]?.before.milestoneId);
          const restored = yield* mirror.restoreMilestone({
            threadId,
            revision: back,
            milestoneId: there[0]!.before.milestoneId,
          });
          expect((yield* mirror.readDocument({ threadId }))[1]?.workingFeatures[1]?.name).toBe(
            "Right",
          );
          const away = yield* pick(URL.replace(ELEMENT, OTHER_TAB), restored.revision);
          yield* pick(URL, away);
          expect(yield* mirror.wentBackTo({ threadId })).toMatchObject({ _tag: "message" });
          return;
        }
        if (how === "sync") yield* mirror.sync({ threadId, discardRevision: last.revision });
        else
          yield* mirror.importPartStudio({
            threadId,
            url: URL.replace(WORKSPACE, "b".repeat(24)),
            discardRevision: last.revision,
          });
        expect(yield* mirror.readDocument({ threadId })).toHaveLength(1);
        expect((yield* world.draft).documentHistory).toBeUndefined();
      }),
  );

  it.effect("Q1 keeps the draft once for each message, just before the agent's first edit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      // Nothing runs, so nobody asked for this.
      yield* addFeature(mirror, "By the user");
      request.now = MessageId.make("first");
      expect(yield* Effect.flip(mirror.readMilestone(before("first")))).toMatchObject({
        reason: "unknown-milestone",
      });
      yield* addFeature(mirror, "One");
      yield* addFeature(mirror, "Two");
      request.now = MessageId.make("second");
      yield* world.editWorking((features) => [...features, added("Three")]);
      yield* mirror.readDraft({ threadId });

      const restarted = yield* world.restart;
      const statesOf = Effect.fnUntraced(function* (message: string) {
        return namesIn((yield* restarted.readMilestone(before(message))).workingFeatures);
      });
      expect(yield* statesOf("first")).toEqual(["By the user", ...namesIn(base)]);
      expect(yield* statesOf("second")).toEqual(["Two", "One", "By the user", ...namesIn(base)]);
      // They are no milestones that somebody chose.
      expect(yield* milestonesIn(restarted)).toEqual([]);

      const { revision } = yield* restarted.readDraft({ threadId });
      yield* restarted.restoreMilestone({ ...before("first"), revision });
      const back = yield* restarted.readDraft({ threadId });
      expect(namesIn(back.workingFeatures)).toEqual(["By the user", ...namesIn(base)]);
      // What came later is still there.
      expect(yield* milestonesIn(restarted)).toMatchObject([{ name: null, canRestore: true }]);
    }),
  );

  it.effect("Q2 a sync makes a state one to look at only, as it does a milestone", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      const discardRevision = (yield* mirror.readDraft({ threadId })).revision;
      world.onshape.edit([...base, added("From Onshape")]);
      yield* mirror.sync({ threadId, discardRevision });
      const { revision } = yield* mirror.readDraft({ threadId });
      expect(namesIn((yield* mirror.readMilestone(before("first"))).workingFeatures)).toEqual(
        namesIn(base),
      );
      const refused = mirror.restoreMilestone({ ...before("first"), revision });
      expect(yield* Effect.flip(refused)).toMatchObject({ reason: "milestone-of-older-base" });
    }),
  );

  it.effect("says of a message from before a sync when nobody has kept the shape before it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, models } = world;
      const shapeless = mirror.requests({ threadId }).pipe(
        Stream.runHead,
        Effect.map((all) => Option.getOrThrow(all).map(({ hasNoShape = false }) => hasNoShape)),
      );
      yield* world.import();
      for (const name of ["first", "second"]) {
        request.now = MessageId.make(name);
        yield* addFeature(mirror, name);
      }
      // Whatever is not there can be built.
      expect(yield* shapeless).toEqual([false, false]);
      const discardRevision = (yield* mirror.readDraft({ threadId })).revision;
      world.onshape.edit([...base, added("From Onshape")]);
      yield* mirror.sync({ threadId, discardRevision });
      expect(yield* shapeless).toEqual([true, true]);
      models.stored.milestones = [before("second").milestoneId];
      expect(yield* shapeless).toEqual([true, false]);

      // A chat that stays open hears of one that goes.
      const seen = yield* Queue.unbounded<ReadonlyArray<boolean>>();
      yield* mirror.requests({ threadId }).pipe(
        Stream.runForEach((all) =>
          Queue.offer(
            seen,
            all.map(({ hasNoShape = false }) => hasNoShape),
          ),
        ),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(seen)).toEqual([true, false]);
      models.stored.milestones = [];
      yield* PubSub.publish(models.keptChanges, threadId);
      expect(yield* Queue.take(seen).pipe(Effect.timeout("10 seconds"))).toEqual([true, true]);
    }),
  );

  it.effect(
    "saves what is made of a milestone before a sync takes its base away, or not at all",
    () =>
      Effect.gen(function* () {
        const { mirror, models, onshape, ...world } = yield* makeWorld;
        yield* world.import();
        const { revision } = yield* world.draft;
        const { milestoneId } = yield* mirror.saveMilestone(
          { threadId, revision, name: "A" },
          "user",
        );
        const about = { threadId, milestoneId };
        const [inside, stored] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        models.hooks.afterDrop = Effect.asVoid(Deferred.succeed(stored, undefined));
        const saving = yield* mirror
          .whileRestorable(
            about,
            Deferred.succeed(inside, undefined).pipe(
              // Long enough for a sync that does not wait.
              Effect.andThen(Deferred.await(stored).pipe(Effect.timeoutOption("200 millis"))),
            ),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(inside);
        onshape.edit([]);
        yield* world.sync();
        expect(yield* Fiber.join(saving)).toEqual(Option.none());
        expect(models.stays).toEqual([false, true]);
        expect(yield* mirror.whileRestorable(about, Effect.die("saved all the same"))).toBeNull();
      }),
  );

  it.effect("S1 S2 keeps the shapes of milestones for the part that was open, and no other", () =>
    Effect.gen(function* () {
      const { mirror, models, onshape, ...world } = yield* makeWorld;
      const { stays } = models;
      const open = (url: string) => mirror.importPartStudio({ threadId, url });
      yield* world.import();
      onshape.edit([...base, added("From Onshape")]);
      yield* world.sync();
      onshape.edit(base);
      yield* world.import();
      expect(stays.splice(0)).toEqual([false, true, true]);
      yield* open(URL.replace(ELEMENT, OTHER_TAB));
      // A copy of the document has tabs with the same ids.
      yield* open(URL.replace(ELEMENT, OTHER_TAB).replace(DOCUMENT, "f".repeat(24)));
      expect(stays.splice(0)).toEqual([false, false]);

      // One that was started here goes on wherever the user puts it, and makes way for another.
      onshape.edit([]);
      yield* world.startPart();
      const { revision } = yield* world.setTarget((yield* world.draft).revision);
      yield* world.setTarget(revision, URL.replace(ELEMENT, OTHER_TAB));
      yield* world.sync();
      expect(stays.splice(0)).toEqual([false, true]);
      yield* world.startPart();
      onshape.edit(base);
      yield* world.import();
      expect(stays.splice(0)).toEqual([false, false]);
    }),
  );

  it.effect("N1 N4 has the shape before a message noted, and no edit waits for it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, models } = world;
      type Note = Parameters<CadModels.CadModels["Service"]["noteDraftShape"]>[0];
      const notes = yield* Queue.unbounded<Note>();
      models.hooks.noteDraftShape = (input) =>
        Queue.offer(notes, input).pipe(Effect.andThen(Effect.never));
      yield* world.import();
      const { manifest, revision } = yield* mirror.readDraft({ threadId });
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      const first = yield* Queue.take(notes);
      expect(first).toMatchObject({
        threadId,
        milestoneId: before("first").milestoneId,
        draftRevision: revision,
        unchanged: { base: manifest!.source },
      });
      expect(first.unchanged!.describe("a model")).toEqual({
        draftRevision: revision,
        features: base.map(({ featureId }) => ({
          featureId,
          status: "OK",
          message: null,
          parameterId: null,
        })),
        stop: null,
        leftOut: [],
        modelId: "a model",
      });
      // Its second edit is no start of anything.
      yield* addFeature(mirror, "Two");
      const { revision: second } = yield* mirror.readDraft({ threadId });
      request.now = MessageId.make("second");
      yield* addFeature(mirror, "Three");
      expect(yield* Queue.take(notes)).toMatchObject({
        milestoneId: before("second").milestoneId,
        draftRevision: second,
        unchanged: null,
      });
      // Onshape's shape of a part that is rolled back lacks features, and nothing says which.
      world.onshape.isRolledBack = true;
      world.onshape.edit(base);
      yield* world.sync((yield* mirror.readDraft({ threadId })).revision);
      request.now = MessageId.make("third");
      yield* addFeature(mirror, "Four");
      expect(yield* Queue.take(notes)).toMatchObject({ unchanged: null });
    }),
  );

  it.effect("Q3 an edit is saved also when the state before it cannot be", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, fs, path } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      yield* fs.writeFileString(path.join(path.dirname(world.directory), "requests"), "in the way");
      yield* addFeature(mirror, "One");
      const { workingFeatures } = yield* mirror.readDraft({ threadId });
      expect(namesIn(workingFeatures)).toEqual(["One", ...namesIn(base)]);
    }),
  );

  const requestsIn = (mirror: CadMirror.CadMirror["Service"]) =>
    mirror.requests({ threadId }).pipe(
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.map((all) => all.map((one) => [one.messageId, one.changes, one.isInDraft] as const)),
    );
  const goBackTo = Effect.fn("goBackTo")(function* (
    mirror: CadMirror.CadMirror["Service"],
    milestoneId: CadMilestoneId,
  ) {
    const { revision } = yield* mirror.readDraft({ threadId });
    yield* mirror.restoreMilestone({ threadId, milestoneId, revision });
  });

  it.effect("refuses to restore only one tab of a multi-part answer", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      world.request.now = MessageId.make("both");
      const first = yield* addFeature(world.mirror, "One");
      const before = yield* world.mirror.importPartStudio(
        { threadId, url: URL.replace(ELEMENT, OTHER_TAB) },
        { revision: first.revision, picked: true, during: (replace) => replace },
      );
      const second = yield* addFeature(world.mirror, "Two");
      expect.soft(second.restore).toBeUndefined();
      expect(
        yield* Effect.flip(
          world.mirror.updateDraft(
            { threadId, revision: second.revision, operations: [] },
            "agent",
            { restoreAnswer: before },
          ),
        ),
      ).toEqual(requestError("draft-has-edits"));
    }),
  );

  it.effect("restores one answer after restart, including the names from a joined edit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      const { mirror, request } = world;
      const before = yield* mirror.readDraft({ threadId });
      request.now = MessageId.make("build");
      const { revision } = yield* addFeature(mirror, "One");
      const look = {
        madeBy: id("One"),
        nth: 0,
        name: "Plate",
        given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] },
      } as const;
      const named = yield* mirror.updateDraft(
        { threadId, revision, operations: [], partLooks: [look] },
        "agent",
        { joinsLast: true },
      );
      expect((yield* world.draft).partLooks).toEqual([look]);
      expect(named.restore).toBe(before.revision);
      const restarted = yield* world.restart;
      request.now = MessageId.make("undo");
      const restored = yield* restarted.updateDraft(
        { threadId, revision: named.revision, operations: [] },
        "agent",
        { restoreAnswer: before.revision },
      );
      expect(yield* restarted.readDraft({ threadId })).toEqual({
        ...before,
        revision: restored.revision,
      });
      const [head] = yield* restarted.readHistory({ threadId });
      expect(head?.redoTo).toBe(named.revision);
      expect(yield* requestsIn(restarted)).toEqual([["build", 2, false]]);
    }),
  );

  it.effect(
    "Q13 a step that joins the edit before it is the same version and the same message",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { mirror, request } = world;
        yield* world.import();
        const earlier = yield* world.history;
        request.now = MessageId.make("first");
        const look = {
          madeBy: id("One"),
          nth: 0,
          name: "Plate",
          given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] },
        } as const;
        const [drawn, named] = yield* mirror.inSteps(
          threadId,
          Effect.gen(function* () {
            const drawn = yield* addFeature(mirror, "One");
            // The user's next message is there before the second step.
            request.now = MessageId.make("second");
            const { revision } = drawn;
            const step = { threadId, revision, operations: [], partLooks: [look] };
            return [drawn, yield* mirror.updateDraft(step, "agent", { joinsLast: true })] as const;
          }),
        );
        expect(named.revision).toBe(drawn.revision + 1);
        const restarted = yield* world.restart;
        const history = yield* restarted.readHistory({ threadId });
        expect(history.slice(1)).toEqual(earlier);
        expect(history[0]).toMatchObject({
          revision: named.revision,
          undoTo: earlier[0]!.revision,
          redoTo: null,
        });
        expect(yield* requestsIn(restarted)).toEqual([["first", 2, true]]);
        expect((yield* restarted.readDraft({ threadId })).partLooks).toEqual([look]);
        // Somebody's edit in between keeps its own version, and the step is refused.
        const late = { threadId, revision: drawn.revision, operations: [], partLooks: [] };
        expect(
          yield* Effect.flip(restarted.updateDraft(late, "agent", { joinsLast: true })),
        ).toEqual(requestError("draft-changed"));
        yield* goBackTo(restarted, before("first").milestoneId);
        expect(yield* requestsIn(restarted)).toEqual([["first", 2, false]]);
        expect((yield* restarted.readDraft({ threadId })).partLooks).toBeUndefined();
      }),
  );

  it.effect("Q15 a feature that an edit of the working file takes out takes its name along", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror } = world;
      yield* world.import();
      yield* addFeature(mirror, "One");
      const { revision } = yield* addFeature(mirror, "Two");
      const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
      const lookOf = (name: string) => ({ madeBy: id(name), nth: 0, name, given });
      const partLooks = [lookOf("One"), lookOf("Two")];
      yield* mirror.updateDraft({ threadId, revision, operations: [], partLooks }, "agent");
      yield* world.editWorking((features) => features.filter(({ name }) => name !== "One"));
      expect((yield* world.draft).partLooks).toEqual([lookOf("Two")]);
      // Another feature with that id is another part.
      yield* addFeature(mirror, "One");
      expect((yield* world.draft).partLooks).toEqual([lookOf("Two")]);
    }),
  );

  it.effect("Q14 a step that is saved late is still for the message of its edit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, disk } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      const [held, free] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const late = yield* mirror.inSteps(
        threadId,
        Effect.gen(function* () {
          const { revision } = yield* addFeature(mirror, "One");
          // Something else has the copy when the second step begins, and the tool has answered meanwhile.
          disk.before = () =>
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(free)));
          yield* Effect.forkChild(
            mirror.saveMilestone({ threadId, revision, name: "Now" }, "agent"),
          );
          yield* Deferred.await(held);
          const given = { count: 1, min: [0, 0, 0], max: [1, 1, 1] } as const;
          const look = { madeBy: id("One"), nth: 0, name: "Plate", given };
          return yield* Effect.forkDetach(
            mirror.updateDraft({ threadId, revision, operations: [], partLooks: [look] }, "agent", {
              joinsLast: true,
            }),
            { startImmediately: true },
          );
        }),
      );
      request.now = MessageId.make("second");
      disk.before = () => Effect.void;
      yield* Deferred.succeed(free, undefined);
      yield* Fiber.join(late);
      expect(yield* requestsIn(yield* world.restart)).toEqual([["first", 2, true]]);
    }),
  );

  // Failures these guard against: a message that changed nothing gets a line; a number counts another
  // message's work; work that was taken out, or that came back, is told wrong, also after a restart.
  it.effect("Q4 tells what came of each message, and what of it is still in the draft", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      expect(yield* requestsIn(mirror)).toEqual([]);
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      yield* addFeature(mirror, "Two");
      request.now = MessageId.make("second");
      yield* addFeature(mirror, "Three");
      // Taken back in the same run.
      request.now = MessageId.make("nothing");
      const { revision } = yield* addFeature(mirror, "Four");
      yield* mirror.updateDraft(
        { threadId, revision, operations: [{ _tag: "delete-feature", featureId: id("Four") }] },
        "agent",
      );
      request.now = MessageId.make("third");
      yield* addFeature(mirror, "Five");
      const all = [
        ["first", 2, true],
        ["second", 1, true],
        ["third", 1, true],
      ];
      expect(yield* requestsIn(mirror)).toEqual(all);

      yield* goBackTo(mirror, before("second").milestoneId);
      const gone = [
        ["first", 2, true],
        ["second", 1, false],
        ["third", 1, false],
      ];
      expect(yield* requestsIn(mirror)).toEqual(gone);
      request.now = MessageId.make("fourth");
      yield* addFeature(mirror, "Six");
      expect(yield* requestsIn(yield* world.restart)).toEqual([...gone, ["fourth", 1, true]]);

      // The milestone that kept the present then brings its messages back, without the newest one.
      const [present] = yield* milestonesIn(mirror);
      yield* goBackTo(mirror, present!.milestoneId);
      expect(yield* requestsIn(mirror)).toEqual([...all, ["fourth", 1, false]]);
    }),
  );

  it.effect("Q6 says where the user went back to, until somebody edits the draft", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      expect(yield* mirror.wentBackTo({ threadId })).toBeNull();
      const rough = yield* mirror.saveMilestone({ threadId, revision, name: "Rough" }, "agent");
      // The draft is just that already, so nothing goes away.
      yield* goBackTo(mirror, rough.milestoneId);
      expect(yield* mirror.wentBackTo({ threadId })).toBeNull();
      yield* goBackTo(mirror, before("first").milestoneId);
      const restarted = yield* world.restart;
      expect(yield* restarted.wentBackTo({ threadId })).toMatchObject({
        _tag: "message",
        text: "Text of first",
        present: { name: "Rough" },
      });
      yield* goBackTo(restarted, rough.milestoneId);
      expect(yield* restarted.wentBackTo({ threadId })).toMatchObject({
        _tag: "milestone",
        milestone: { name: "Rough" },
        present: { name: null },
      });
      yield* addFeature(restarted, "Two");
      expect(yield* restarted.wentBackTo({ threadId })).toBeNull();
    }),
  );

  it.effect("Q8 undo and redo of going back count what the draft holds then", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      request.now = MessageId.make("second");
      yield* addFeature(mirror, "Two");
      yield* goBackTo(mirror, before("second").milestoneId);
      const isInDraft = Effect.map(requestsIn(mirror), (all) => all.map(([, , is]) => is));
      expect(yield* isInDraft).toEqual([true, false]);
      const [{ undoTo, redoTo } = { undoTo: null, redoTo: null }] = yield* mirror.readHistory({
        threadId,
      });
      // Going back one step is an undo, so the way forward is a redo.
      const version = yield* mirror.readDraftVersion({ threadId, revision: (redoTo ?? undoTo)! });
      const { revision, workingFeatures } = yield* mirror.readDraft({ threadId });
      const known = new Set(workingFeatures.map(({ featureId }) => featureId));
      yield* mirror.updateDraft(
        {
          threadId,
          revision,
          operations: version.workingFeatures
            .filter(({ featureId }) => !known.has(featureId))
            .map((feature) => ({ _tag: "add-feature", feature, afterFeatureId: null })),
        },
        "user",
      );
      expect(yield* isInDraft).toEqual([true, true]);
      // Undo of that takes it out again, and it is still where going back had kept it.
      const again = yield* mirror.readDraft({ threadId });
      yield* mirror.updateDraft(
        {
          threadId,
          revision: again.revision,
          operations: again.workingFeatures
            .filter(({ featureId }) => !known.has(featureId))
            .map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
        },
        "user",
      );
      expect(yield* isInDraft).toEqual([true, false]);
      const all = Option.getOrThrow(yield* mirror.requests({ threadId }).pipe(Stream.runHead));
      const [kept] = yield* milestonesIn(mirror);
      expect(all.map(({ keptIn }) => keptIn)).toEqual([null, kept!.milestoneId]);
      // Another part holds nothing of it.
      const now = yield* mirror.readDraft({ threadId });
      yield* world.startPart(now.revision);
      expect(yield* isInDraft).toEqual([false, false]);
    }),
  );

  it.effect(
    "Q9 counts the agent's own edits only, for the message that ran when they were made",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { mirror, request } = world;
        yield* world.import();
        request.now = MessageId.make("nothing");
        const { revision } = yield* addFeature(mirror, "One");
        yield* mirror.updateDraft(
          { threadId, revision, operations: [{ _tag: "delete-feature", featureId: id("One") }] },
          "agent",
        );
        request.now = null;
        const edited = yield* mirror.readDraft({ threadId });
        yield* mirror.updateDraft(
          {
            threadId,
            revision: edited.revision,
            operations: [{ _tag: "add-feature", feature: added("By hand"), afterFeatureId: null }],
          },
          "user",
        );
        expect(yield* requestsIn(mirror)).toEqual([]);

        // Its edit in the working file is found only after it has stopped.
        request.last = MessageId.make("files");
        yield* world.editWorking((features) => [...features, added("Two")]);
        /** In seconds. */
        const savedAt = 1_773_774_748;
        yield* world.fs.utimes(world.workingPath, savedAt, savedAt);
        expect(yield* requestsIn(mirror)).toEqual([["files", 1, true]]);
        expect(request.askedAt).toBe(savedAt * 1_000);
      }),
  );

  it.effect("Q11 the state before a message is that of its first saved edit, or none", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, fs, path } = world;
      yield* world.import();
      // The state is kept, and then the disk is full for the draft.
      request.now = MessageId.make("first");
      const steps = world.disk.steps;
      const folder = path.join(path.dirname(world.directory), "requests");
      world.disk.fails = (step) => step > steps + 3;
      yield* Effect.exit(addFeature(mirror, "Lost"));
      world.disk.fails = () => false;
      expect(yield* fs.exists(folder)).toBe(true);
      expect(namesIn((yield* mirror.readDraft({ threadId })).workingFeatures)).not.toContain(
        "Lost",
      );
      const { revision } = yield* mirror.readDraft({ threadId });
      yield* mirror.updateDraft(
        {
          threadId,
          revision,
          operations: [{ _tag: "add-feature", feature: added("By hand"), afterFeatureId: null }],
        },
        "user",
      );
      yield* addFeature(mirror, "One");
      const stateOf = (message: string) =>
        Effect.map(mirror.readMilestone(before(message)), (one) => namesIn(one.workingFeatures));
      expect(yield* stateOf("first")).toEqual(["By hand", ...namesIn(base)]);

      // It cannot be kept at the first edit, so the second one must not pass for that.
      request.now = MessageId.make("second");
      yield* fs.rename(folder, `${folder}-away`);
      yield* fs.writeFileString(folder, "in the way");
      yield* addFeature(mirror, "Two");
      yield* fs.remove(folder);
      yield* fs.rename(`${folder}-away`, folder);
      yield* addFeature(mirror, "Three");
      expect(yield* Effect.flip(stateOf("second"))).toMatchObject({ reason: "unknown-milestone" });
      expect(yield* requestsIn(mirror)).toEqual([["first", 1, true]]);
    }),
  );

  it.effect("Q12 undo of the first edit takes its message out, and another order counts", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.startPart();
      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      yield* mirror.updateDraft(
        { threadId, revision, operations: [{ _tag: "delete-feature", featureId: id("One") }] },
        "user",
      );
      expect(yield* requestsIn(mirror)).toEqual([["first", 1, false]]);
      yield* addFeature(mirror, "One");
      yield* addFeature(mirror, "Two");
      request.now = MessageId.make("second");
      const listed = yield* world.readWorking;
      expect(listed.features).toHaveLength(2);
      yield* world.editWorking((features) => features.toReversed());
      expect(yield* requestsIn(mirror)).toEqual([
        ["first", 2, true],
        ["second", 1, true],
      ]);
    }),
  );

  it.effect("Q13 the list hears of an edit in the working file by itself", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      const heard = yield* mirror.requests({ threadId }).pipe(
        Stream.filter((all) => all.length > 0),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      // Somebody looks at the draft, but asks nothing about messages.
      yield* mirror.status({ threadId }).pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(world.disk.watching);
      yield* world.editWorking((features) => [...features, added("One")]);
      const [state] = Option.getOrThrow(yield* Fiber.join(heard));
      expect(state).toMatchObject({ messageId: "first", changes: 1, isInDraft: true });
    }),
  );

  it.effect("Q14 a copy from before Weaver noted messages undoes to nobody's work", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, fs, path } = world;
      yield* world.import();
      yield* addFeature(mirror, "Old");
      const file = path.join(path.dirname(world.directory), "local-copy.json");
      const stored = JSON.parse(yield* fs.readFileString(file));
      delete stored.requests;
      for (const version of stored.history) delete version.requests;
      yield* fs.writeFileString(file, JSON.stringify(stored));

      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      expect(yield* requestsIn(mirror)).toEqual([["first", 1, true]]);
      yield* mirror.updateDraft(
        { threadId, revision, operations: [{ _tag: "delete-feature", featureId: id("One") }] },
        "user",
      );
      expect(yield* requestsIn(mirror)).toEqual([["first", 1, false]]);
    }),
  );

  it.effect("Q15 the same shape made for two messages comes back as the right one's work", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      yield* goBackTo(mirror, before("first").milestoneId);
      request.now = MessageId.make("second");
      yield* addFeature(mirror, "One");
      yield* goBackTo(mirror, before("second").milestoneId);
      const all = Option.getOrThrow(yield* mirror.requests({ threadId }).pipe(Stream.runHead));
      expect(all).toMatchObject([
        { messageId: "first", isInDraft: false },
        { messageId: "second", isInDraft: false },
      ]);
      expect(all[0]!.keptIn).not.toBe(all[1]!.keptIn);
      yield* goBackTo(mirror, all[1]!.keptIn!);
      expect(yield* requestsIn(mirror)).toEqual([
        ["first", 1, false],
        ["second", 1, true],
      ]);

      // Another part does not take the second one's work out, so nothing says that it did.
      const { revision } = yield* mirror.readDraft({ threadId });
      yield* world.startPart(revision);
      const later = Option.getOrThrow(yield* mirror.requests({ threadId }).pipe(Stream.runHead));
      expect(later[0]!.keptIn).toBe(all[0]!.keptIn);
      expect(later[1]).toMatchObject({ isInDraft: false, keptIn: null });
    }),
  );

  it.effect("Q16 a message for a part started here stays with that part, wherever it goes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, onshape, request } = world;
      onshape.edit([]);
      yield* world.startPart();
      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      expect(yield* requestsIn(mirror)).toEqual([["first", 1, true]]);
      // It lands in a new Part Studio, which is the same part.
      const linked = yield* world.setTarget(revision);
      onshape.edit([added("One")]);
      yield* world.sync(linked.revision);
      request.now = MessageId.make("second");
      yield* addFeature(mirror, "Two");
      expect(yield* requestsIn(mirror)).toEqual([
        ["first", 1, false],
        ["second", 1, true],
      ]);

      yield* world.startPart((yield* world.draft).revision);
      request.now = MessageId.make("third");
      const dropped = yield* addFeature(mirror, "Three");
      const messages = Effect.map(
        Effect.suspend(() => requestsIn(world.mirror)),
        (all) => all.map(([message]) => message),
      );
      // The second one's says itself which Part Studio it is of.
      expect(yield* messages).toEqual(["second", "third"]);
      // The first part again, and the new one has nothing left to be compared with.
      yield* world.import(dropped.revision);
      expect(yield* messages).toEqual(["first", "second"]);
      expect(yield* requestsIn(yield* world.restart)).toEqual([
        ["first", 1, false],
        ["second", 1, false],
      ]);
      // Another one that is started here is not the first one either.
      yield* world.startPart();
      expect(yield* messages).toEqual(["second"]);
    }),
  );

  it.effect("Q17 a merge that could not be read back leaves the messages with their part", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, onshape, request } = world;
      onshape.edit([]);
      yield* world.startPart();
      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      const linked = yield* world.setTarget(revision);
      const messages = Effect.map(requestsIn(mirror), (all) => all.map(([message]) => message));
      // More versions since than the history keeps, so the one that was sent is not in it any more.
      request.now = null;
      for (let nth = 0; nth < 50; nth++) yield* addFeature(mirror, `More ${nth}`);
      expect((yield* world.history).some((one) => one.revision === linked.revision)).toBe(false);
      onshape.edit([added("One")]);
      // Onshape has merged it, and nobody could read it back.
      const draftRevision = linked.revision;
      const { source } = (yield* world.draft).manifest!;
      const elsewhere = { ...source, elementId: OnshapeElementId.make(otherTab(0)) };
      yield* mirror.noteMerge({ threadId, draftRevision, source: elsewhere });
      const stored = world.path.join(world.path.dirname(world.directory), "local-copy.json");
      expect(yield* world.fs.readFileString(stored)).not.toContain("landedIn");
      yield* mirror.noteMerge({ threadId, draftRevision, source });
      expect(yield* messages).toEqual(["first"]);

      // Another part comes first, and then the one that was merged.
      yield* world.startPart((yield* world.draft).revision);
      expect(yield* messages).toEqual([]);
      yield* world.import((yield* world.draft).revision);
      expect(yield* messages).toEqual(["first"]);
    }),
  );

  it.effect(
    "Q18 a milestone that does not say whose work it holds is not taken for the present",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { mirror, request, fs, path } = world;
        yield* world.import();
        // From before Weaver noted it, and the same shape as both messages will make.
        const { revision } = yield* addFeature(mirror, "One");
        yield* mirror.saveMilestone({ threadId, revision, name: "Old" }, "user");
        const folder = path.join(path.dirname(world.directory), "milestones");
        const [name] = yield* fs.readDirectory(folder);
        const { requests: _whose, ...old } = JSON.parse(
          yield* fs.readFileString(path.join(folder, name!)),
        );
        yield* fs.writeFileString(path.join(folder, name!), JSON.stringify(old));
        const again = yield* world.restart;
        yield* again.updateDraft(
          {
            threadId,
            revision,
            operations: [{ _tag: "delete-feature", featureId: id("One") }],
          },
          "user",
        );

        const keptFor = Effect.fnUntraced(function* (message: string) {
          request.now = MessageId.make(message);
          yield* addFeature(again, "One");
          yield* goBackTo(again, before(message).milestoneId);
          const all = Option.getOrThrow(yield* again.requests({ threadId }).pipe(Stream.runHead));
          return all.find(({ messageId }) => messageId === message)!.keptIn!;
        });
        const [first, second] = [yield* keptFor("first"), yield* keptFor("second")];
        expect(first).not.toBe(second);
        yield* goBackTo(again, first);
        expect(yield* requestsIn(again)).toEqual([
          ["first", 1, true],
          ["second", 1, false],
        ]);
      }),
  );

  it.effect("Q10 keeps the present again when the milestone that had it is damaged", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request, fs, path } = world;
      yield* world.import();
      request.now = MessageId.make("first");
      const { revision } = yield* addFeature(mirror, "One");
      yield* mirror.saveMilestone({ threadId, revision, name: "Rough" }, "agent");
      expect(yield* milestonesIn(mirror)).toHaveLength(1);
      const folder = path.join(path.dirname(world.directory), "milestones");
      const [name] = yield* fs.readDirectory(folder);
      // Still a milestone, but not the one it was.
      const text = yield* fs.readFileString(path.join(folder, name!));
      yield* fs.writeFileString(path.join(folder, name!), text.replaceAll('"One"', '"Other"'));
      yield* goBackTo(mirror, before("first").milestoneId);
      const saved = yield* milestonesIn(yield* world.restart);
      expect(saved).toMatchObject([{ name: "Rough" }, { name: null }]);
      const { milestoneId } = saved[1]!;
      const { workingFeatures } = yield* world.mirror.readMilestone({ threadId, milestoneId });
      expect(namesIn(workingFeatures)).toEqual(["One", ...namesIn(base)]);
    }),
  );

  it.effect("Q7 keeps and counts the names and colors of parts too", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, request } = world;
      yield* world.import();
      const look = (name: string): CadPartLook => ({
        madeBy: id("One"),
        nth: 0,
        name,
        given: { count: 1, min: [0, 0, 0], max: [1, 1, 1] },
      });
      const nameIt = Effect.fn("nameIt")(function* (name: string) {
        const { revision } = yield* mirror.readDraft({ threadId });
        const partLooks = [look(name)];
        yield* mirror.updateDraft({ threadId, revision, operations: [], partLooks }, "agent");
      });
      request.now = MessageId.make("first");
      yield* addFeature(mirror, "One");
      yield* nameIt("Hood");
      request.now = MessageId.make("second");
      yield* nameIt("Left hood");
      expect(yield* requestsIn(mirror)).toEqual([
        ["first", 2, true],
        ["second", 1, true],
      ]);
      yield* goBackTo(mirror, before("second").milestoneId);
      expect((yield* mirror.readDraft({ threadId })).partLooks).toEqual([look("Hood")]);
    }),
  );

  it.effect(
    "Q5 a sync that drops the draft leaves the way to look at it, and counts none of it",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { mirror, request } = world;
        yield* world.import();
        request.now = MessageId.make("first");
        const { revision } = yield* addFeature(mirror, "One");
        world.onshape.edit([...base, added("From Onshape")]);
        yield* mirror.sync({ threadId, discardRevision: revision });
        expect(yield* requestsIn(mirror)).toEqual([["first", 1, false]]);
        const [state] = Option.getOrThrow(
          yield* mirror.requests({ threadId }).pipe(Stream.runHead),
        );
        expect(state).toMatchObject({ before: { canRestore: false } });
        // It goes on for the same message, and what others changed is not its work.
        yield* addFeature(mirror, "Two");
        expect(yield* requestsIn(mirror)).toEqual([["first", null, true]]);
      }),
  );

  it.effect("G2 G7 a stale window neither saves a milestone nor goes back", () =>
    Effect.gen(function* () {
      const { mirror, import: importMain } = yield* makeWorld;
      yield* importMain();
      const { revision } = yield* mirror.readDraft({ threadId });
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision, name: "Start" },
        "user",
      );
      yield* addFeature(mirror, "Unseen");
      const draft = yield* mirror.readDraft({ threadId });
      for (const refusal of [
        Effect.flip(mirror.saveMilestone({ threadId, revision, name: "Late" }, "user")),
        Effect.flip(mirror.restoreMilestone({ threadId, milestoneId, revision })),
      ])
        expect(yield* refusal).toMatchObject({ reason: "draft-changed" });
      expect(yield* mirror.readDraft({ threadId })).toEqual(draft);
      expect(yield* milestonesIn(mirror)).toHaveLength(1);

      const names = ["A", "B", "C", "D"];
      yield* Effect.forEach(
        names,
        (name) => mirror.saveMilestone({ threadId, revision: draft.revision, name }, "user"),
        { concurrency: "unbounded" },
      );
      const saved = (yield* milestonesIn(mirror)).map(({ name }) => name);
      expect(saved.toSorted()).toEqual([...names, "Start"]);
    }),
  );

  it.effect("G3 a milestone of an older base can be read, and not gone back to", () =>
    Effect.gen(function* () {
      const { onshape, mirror, import: importMain } = yield* makeWorld;
      yield* importMain();
      const { revision } = yield* addFeature(mirror, "First");
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision, name: "Before" },
        "user",
      );
      // The merge put the draft's feature into main under an id of Onshape's.
      onshape.edit([added("Merged"), ...base]);
      yield* mirror.sync({ threadId, discardRevision: revision });
      const draft = yield* mirror.readDraft({ threadId });
      expect(yield* milestonesIn(mirror)).toMatchObject([{ name: "Before", canRestore: false }]);
      const refused = mirror.restoreMilestone({
        threadId,
        milestoneId,
        revision: draft.revision,
      });
      expect(yield* Effect.flip(refused)).toMatchObject({ reason: "milestone-of-older-base" });
      expect(yield* mirror.milestoneDraft({ threadId, milestoneId })).toMatchObject({
        draft: { revision, manifest: null, operations: [{ _tag: "add-feature" }] },
        canRestore: false,
      });
      expect(yield* mirror.readDraft({ threadId })).toEqual(draft);
      const { workingFeatures } = yield* mirror.readMilestone({ threadId, milestoneId });
      expect(namesIn(workingFeatures)).toEqual(["First", ...namesIn(base)]);
    }),
  );

  it.effect(
    "a part that is not in Onshape has milestones, and only parts from nothing take them",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror } = world;
        yield* world.startPart();
        const { revision } = yield* addFeature(mirror, "First");
        const { milestoneId, ...milestone } = yield* mirror.saveMilestone(
          { threadId, revision, name: "Mine" },
          "agent",
        );
        expect(milestone).toMatchObject({ source: null, partStudio: null, featureCount: 1 });
        const goBack = Effect.gen(function* () {
          const now = yield* world.mirror.readDraft({ threadId });
          yield* world.mirror.restoreMilestone({ threadId, milestoneId, revision: now.revision });
          return namesIn((yield* world.mirror.readDraft({ threadId })).workingFeatures);
        });
        yield* addFeature(mirror, "Second");
        expect(yield* goBack).toEqual(["First"]);

        // Another part from nothing. What was there is still a milestone, also after a restart.
        const again = yield* mirror.readDraft({ threadId });
        yield* world.startPart(again.revision);
        expect(yield* goBack).toEqual(["First"]);
        expect(yield* milestonesIn(yield* world.restart)).toMatchObject([
          { name: "Mine", canRestore: true },
          { name: null, canRestore: true },
          { name: null, canRestore: true, featureCount: 0 },
        ]);

        // A Part Studio with features is not made from nothing.
        const last = yield* world.mirror.readDraft({ threadId });
        yield* world.import(last.revision);
        expect(yield* milestonesIn(world.mirror)).toMatchObject(
          Array.from({ length: 3 }, () => ({ canRestore: false })),
        );
        expect(yield* Effect.flip(goBack)).toMatchObject({ reason: "milestone-of-older-base" });

        onshape.edit([]);
        const imported = yield* world.mirror.readDraft({ threadId });
        yield* world.mirror.sync({ threadId, discardRevision: imported.revision });
        expect(yield* goBack).toEqual(["First"]);
      }),
  );

  it.effect("G4 G5 milestones outlive edits, restarts, imports and damaged files", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, fs, path, directory } = world;
      yield* world.import();
      const start = yield* mirror.readDraft({ threadId });
      for (const name of ["One", "Two", "Three"])
        yield* mirror.saveMilestone({ threadId, revision: start.revision, name }, "user");
      for (let edit = 0; edit < 55; edit += 1) yield* addFeature(mirror, `Edit ${edit}`);
      expect((yield* mirror.readHistory({ threadId })).length).toBeLessThan(55);

      const folder = path.join(directory, "..", "milestones");
      const [first, second] = (yield* fs.readDirectory(folder)).toSorted();
      yield* fs.writeFileString(path.join(folder, second!), '{"formatVersion":1,"mile');
      yield* fs.writeFileString(path.join(directory, "..", "local-copy.json"), "{");
      const restarted = yield* world.restart;
      const readable = yield* milestonesIn(restarted);
      expect(readable.map(({ name }) => name)).toEqual(["One", "Three"]);
      // Still to be read, but whether it is of this part is not known, and is not claimed either.
      const one = { threadId, milestoneId: readable[0]!.milestoneId };
      expect((yield* restarted.readMilestone(one)).workingFeatures).toEqual(start.workingFeatures);
      expect(yield* Effect.flip(restarted.milestoneDraft(one))).toEqual(
        requestError("storage-failed"),
      );
      yield* restarted.importPartStudio({ threadId, url: URL, discardRevision: 0 });
      const { revision } = yield* restarted.readDraft({ threadId });
      yield* restarted.saveMilestone({ threadId, revision, name: "Four" }, "user");
      const all = yield* milestonesIn(restarted);
      expect(all.map(({ name }) => name)).toEqual(["One", "Three", "Four"]);
      expect(yield* fs.exists(path.join(folder, second!))).toBe(true);
      expect(first).toContain(all[0]!.milestoneId);
    }),
  );

  it.effect("G1 G5 a full disk at any step of going back loses neither draft", () =>
    Effect.gen(function* () {
      // Until no step is left to fail.
      for (let failing = 1; ; failing += 1) {
        const { mirror, disk, import: importMain } = yield* makeWorld;
        yield* importMain();
        const { revision } = yield* mirror.readDraft({ threadId });
        const { milestoneId } = yield* mirror.saveMilestone(
          { threadId, revision, name: "Start" },
          "user",
        );
        const present = yield* addFeature(mirror, "Work");
        const goBack = mirror.restoreMilestone({
          threadId,
          milestoneId,
          revision: present.revision,
        });
        const seen = yield* mirror.milestones({ threadId }).pipe(
          Stream.filter((all) => all.length === 2),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* milestonesIn(mirror);
        const before = disk.steps;
        disk.fails = (step) => step === before + failing;
        const wentBack = Exit.isSuccess(yield* Effect.exit(goBack));
        const isPastLast = disk.steps < before + failing;
        disk.fails = () => false;
        const { workingFeatures } = yield* mirror.readDraft({ threadId });
        const kept = yield* milestonesIn(mirror);
        expect(kept[0]).toMatchObject({ name: "Start" });
        // Whoever has the list open hears of the kept draft, also when going back failed after it.
        if (kept.length === 2) yield* Fiber.join(seen).pipe(Effect.timeout("5 seconds"));
        if (wentBack) {
          expect(namesIn(workingFeatures)).toEqual(namesIn(base));
          const saved = yield* mirror.readMilestone({
            threadId,
            milestoneId: kept[1]!.milestoneId,
          });
          expect(namesIn(saved.workingFeatures)).toEqual(["Work", ...namesIn(base)]);
          if (isPastLast) return;
        } else {
          expect(namesIn(workingFeatures)).toEqual(["Work", ...namesIn(base)]);
        }
      }
    }),
  );

  const importFrom = (
    mirror: CadMirror.CadMirror["Service"],
    url: string,
    discardRevision?: number,
  ) =>
    mirror.importPartStudio({
      threadId,
      url,
      ...(discardRevision !== undefined && { discardRevision }),
    });

  it.effect("G3 going back after a read without ids makes no edit nobody made", () =>
    Effect.gen(function* () {
      const { onshape, mirror } = yield* makeWorld;
      onshape.edit([...base, picking("Pick", "edge1")]);
      yield* importFrom(mirror, URL);
      const { revision } = yield* addFeature(mirror, "First");
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision, name: "Before" },
        "user",
      );
      const elsewhere = URL.replace(WORKSPACE, "b".repeat(24));
      yield* importFrom(mirror, elsewhere, revision);
      onshape.edit([...base, picking("Pick", "edge2")]);
      onshape.losesIds = true;
      yield* importFrom(mirror, URL);

      const now = yield* mirror.readDraft({ threadId });
      const shown = yield* mirror.readMilestone({ threadId, milestoneId });
      const rebuilt = yield* mirror.milestoneDraft({ threadId, milestoneId });
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision: now.revision });
      const draft = yield* mirror.readDraft({ threadId });
      const { operations, baseFeatures, workingFeatures } = draft;
      // What the panel compares and what this computer builds is what going back gives.
      expect(shown).toEqual({ baseFeatures, workingFeatures, variableChanges: [], partLooks: [] });
      const { manifest } = now;
      expect(rebuilt).toEqual({
        draft: { ...draft, revision, manifest, partLooks: [] },
        canRestore: true,
      });
      expect(operations).toMatchObject([{ _tag: "add-feature", feature: { name: "First" } }]);
    }),
  );

  /** A feature with these edges in one parameter, each a pick by id alone. */
  const pickingAll = (...edges: ReadonlyArray<string>): OnshapeFeature => ({
    ...added("Pick"),
    parameters: [
      {
        parameterId: "entities",
        queries: edges.map((edge) => ({
          nodeId: `node ${edge === "edge9" ? 9 : 1}`,
          queryString: "",
          deterministicIds: edge === "" ? [] : [edge],
        })),
      },
    ],
  });
  /** The first copy has the pick on edge1. Then main moves it to edge2, and is read without ids. */
  const readAgainWithoutIds = Effect.fn("readAgainWithoutIds")(function* (
    { onshape, mirror }: Effect.Success<typeof makeWorld>,
    discardRevision: number,
  ) {
    yield* importFrom(mirror, URL.replace(WORKSPACE, "b".repeat(24)), discardRevision);
    onshape.edit([...base, pickingAll("edge2")]);
    onshape.losesIds = true;
    yield* importFrom(mirror, URL);
    return yield* mirror.readDraft({ threadId });
  });
  const edit = Effect.fn("edit")(function* (
    mirror: CadMirror.CadMirror["Service"],
    feature: OnshapeFeature,
  ) {
    const { revision } = yield* mirror.readDraft({ threadId });
    return yield* mirror.updateDraft(
      { threadId, revision, operations: [{ _tag: "update-feature", feature }] },
      "user",
    );
  });

  it.effect("G3 what Apply sends after going back does not undo a pick changed in Onshape", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { onshape, mirror } = world;
      onshape.edit([...base, pickingAll("edge1")]);
      yield* importFrom(mirror, URL);
      const { revision } = yield* edit(mirror, pickingAll("edge1", "edge9"));
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision, name: "Second edge" },
        "user",
      );
      const now = yield* readAgainWithoutIds(world, revision);
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision: now.revision });

      const draft = yield* mirror.readDraft({ threadId });
      expect(draft.baseFeatures).toEqual(now.baseFeatures);
      const plan = (main: ReadonlyArray<OnshapeFeature>) =>
        planSteps({ base: draft.baseFeatures, main, operations: draft.operations });
      // The base alone does not say which edge it was, so Apply has to read main again.
      expect(plan(draft.baseFeatures).unreadable).toEqual(["Pick"]);
      const [step] = plan([...base, pickingAll("edge2")]).steps;
      expect(JSON.stringify(step?._tag === "update" && step.to)).toMatch(/edge2.*edge9/);
    }),
  );

  it.effect(
    "G1 a pick someone made on a base without ids is still an edit after going to and fro",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror } = world;
        onshape.edit([...base, pickingAll("edge1")]);
        yield* importFrom(mirror, URL);
        const start = yield* mirror.readDraft({ threadId });
        const first = yield* mirror.saveMilestone(
          { threadId, revision: start.revision, name: "Start" },
          "user",
        );
        yield* readAgainWithoutIds(world, start.revision);
        const mine = yield* edit(mirror, pickingAll("edge1"));
        const { operations } = yield* mirror.readDraft({ threadId });
        expect(operations).toHaveLength(1);
        const second = yield* mirror.saveMilestone(
          { threadId, revision: mine.revision, name: "Mine" },
          "user",
        );
        let { revision } = mine;
        for (const { milestoneId } of [first, second])
          ({ revision } = yield* mirror.restoreMilestone({ threadId, milestoneId, revision }));
        expect((yield* mirror.readDraft({ threadId })).operations).toEqual(operations);
        expect((yield* milestonesIn(mirror)).map(({ name }) => name)).toEqual(["Start", "Mine"]);
      }),
  );

  it.effect("G3 G8 the list says after new ids what it says after a restart", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { onshape, mirror } = world;
      onshape.edit([...base, pickingAll("edge1")]);
      yield* importFrom(mirror, URL);
      const { revision } = yield* mirror.readDraft({ threadId });
      yield* mirror.saveMilestone({ threadId, revision, name: "Old" }, "user");
      const unread = yield* readAgainWithoutIds(world, revision);
      expect(yield* milestonesIn(mirror)).toMatchObject([{ canRestore: true }]);
      // Read once more at the same microversion, now with ids.
      onshape.losesIds = false;
      yield* importFrom(mirror, URL, unread.revision);
      const said = yield* milestonesIn(mirror);
      expect(said).toMatchObject([{ canRestore: false }]);
      expect(yield* milestonesIn(yield* world.restart)).toEqual(said);
    }),
  );

  it.effect("G8 going to and fro keeps one copy when the ids are missing by now", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { onshape, mirror } = world;
      onshape.edit([...base, pickingAll("edge1")]);
      yield* importFrom(mirror, URL);
      const { revision } = yield* addFeature(mirror, "First");
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision, name: "Kept" },
        "user",
      );
      const unread = yield* readAgainWithoutIds(world, revision);
      expect(unread.baseFeatures.at(-1)).toEqual(pickingAll(""));
      let now = unread.revision;
      const goTo = Effect.fnUntraced(function* (to: typeof milestoneId) {
        now = (yield* mirror.restoreMilestone({ threadId, milestoneId: to, revision: now }))
          .revision;
      });
      yield* goTo(milestoneId);
      const [, automatic] = yield* milestonesIn(mirror);
      yield* goTo(automatic!.milestoneId);
      yield* goTo(milestoneId);
      expect((yield* milestonesIn(mirror)).map(({ name }) => name)).toEqual(["Kept", null]);
    }),
  );

  it.effect("G3 a milestone of another Part Studio with the same features is not offered", () =>
    Effect.gen(function* () {
      const { mirror } = yield* makeWorld;
      yield* importFrom(mirror, URL);
      const { revision } = yield* addFeature(mirror, "First");
      yield* mirror.saveMilestone({ threadId, revision, name: "Before" }, "user");
      yield* importFrom(mirror, URL.replace(DOCUMENT, "9".repeat(24)), revision);
      expect(yield* milestonesIn(mirror)).toMatchObject([{ name: "Before", canRestore: false }]);
      yield* importFrom(mirror, URL);
      expect(yield* milestonesIn(mirror)).toMatchObject([{ name: "Before", canRestore: true }]);
    }),
  );

  it.effect("G5 a file the disk will not give hides one milestone, and the others work", () =>
    Effect.gen(function* () {
      const { mirror, disk, fs, path, directory } = yield* makeWorld;
      yield* importFrom(mirror, URL);
      const { revision } = yield* mirror.readDraft({ threadId });
      const [one, two] = yield* Effect.forEach(["One", "Two"], (name) =>
        mirror.saveMilestone({ threadId, revision, name }, "user"),
      );
      yield* fs.makeDirectory(path.join(directory, "..", "milestones", "backup.json"));
      disk.failsToRead = (target) => target.includes(two!.milestoneId);
      expect(yield* milestonesIn(mirror)).toMatchObject([{ name: "One" }]);
      const present = yield* addFeature(mirror, "Work");
      yield* mirror.restoreMilestone({
        threadId,
        milestoneId: one!.milestoneId,
        revision: present.revision,
      });
      disk.failsToRead = () => false;
      expect((yield* milestonesIn(mirror)).map(({ name }) => name)).toEqual(["One", "Two", null]);
    }),
  );

  it.effect("G8 a draft whose missing ids have arrived is still the one that was kept", () =>
    Effect.gen(function* () {
      const { onshape, mirror } = yield* makeWorld;
      onshape.edit([...base, picking("Pick", "edge1")]);
      onshape.losesIds = true;
      yield* importFrom(mirror, URL);
      const start = yield* mirror.readDraft({ threadId });
      const { milestoneId } = yield* mirror.saveMilestone(
        { threadId, revision: start.revision, name: "Start" },
        "user",
      );
      const first = yield* addFeature(mirror, "First");
      yield* mirror.saveMilestone({ threadId, revision: first.revision, name: "First" }, "user");
      // Something in another tab changed, and this read has the ids.
      onshape.losesIds = false;
      onshape.edit([...base, picking("Pick", "edge1")]);
      yield* mirror.sync({ threadId });
      const { revision } = yield* mirror.readDraft({ threadId });
      yield* mirror.restoreMilestone({ threadId, milestoneId, revision });
      expect((yield* milestonesIn(mirror)).map(({ name }) => name)).toEqual(["Start", "First"]);
    }),
  );

  it.effect("an open list reads each milestone once, however often the draft is edited", () =>
    Effect.gen(function* () {
      const { mirror, disk } = yield* makeWorld;
      yield* importFrom(mirror, URL);
      const { revision } = yield* mirror.readDraft({ threadId });
      for (const name of ["One", "Two", "Three"])
        yield* mirror.saveMilestone({ threadId, revision, name }, "user");
      let reads = 0;
      disk.failsToRead = (target) => {
        if (target.includes("milestones")) reads += 1;
        return false;
      };
      yield* milestonesIn(mirror);
      for (let edit = 0; edit < 5; edit += 1) {
        yield* addFeature(mirror, `Edit ${edit}`);
        yield* milestonesIn(mirror);
      }
      expect(reads).toBe(3);
    }),
  );

  /** A sketch as Onshape lists it: what its constraint refers to is only an id. */
  const wordless = (featureId: string, edge = "JFB"): OnshapeFeature => ({
    ...added(featureId),
    featureType: "newSketch",
    constraints: [
      {
        btType: "BTMSketchConstraint-2",
        entityId: "pinned",
        parameters: [{ parameterId: "externalSecond", queries: [{ deterministicIds: [edge] }] }],
      },
    ],
  });
  const isTextRead = ({ path }: OnshapeCall) => path.endsWith("/featurescriptrepresentation");

  it.effect("leaving the last cold link cancels the mesh and lets the next open retry", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      world.onshape.before = (path) =>
        path.endsWith("/gltf")
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(stopped, undefined)),
            )
          : Effect.void;
      const first = yield* Effect.forkChild(world.import());
      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(first);
      yield* Deferred.await(stopped).pipe(Effect.timeout("2 seconds"));
      expect(world.models.saves).toHaveLength(0);
      world.onshape.before = () => Effect.void;
      yield* world.import();
      expect(world.models.saves).toHaveLength(1);
      expect(world.onshape.calls.filter(({ path }) => path.endsWith("/gltf"))).toHaveLength(2);
    }),
  );

  it.effect("cold links in two chats share reads and one model but keep separate drafts", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { onshape, mirror } = world;
      const next = ThreadId.make("another");
      const first = yield* Deferred.make<void>();
      const both = yield* Deferred.make<void>();
      const mesh = yield* Deferred.make<void>();
      onshape.before = (path) => (path.endsWith("/gltf") ? Deferred.await(mesh) : Effect.void);
      const start = (threadId: ThreadId, ready: Deferred.Deferred<void>) =>
        mirror
          .importPartStudio({ threadId, url: URL }, undefined, () =>
            Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkChild);
      const one = yield* start(threadId, first);
      yield* Deferred.await(first).pipe(Effect.timeout("2 seconds"));
      const two = yield* start(next, both);
      yield* Deferred.await(both).pipe(Effect.timeout("2 seconds"));
      yield* Deferred.succeed(mesh, undefined);
      const revision = yield* Fiber.join(one);
      yield* Fiber.join(two);
      for (const suffix of ["/gltf", "/features", "/variables", "/featurescript", "/elements"])
        expect(
          onshape.calls.filter(({ path }) => path.endsWith(suffix)),
          suffix,
        ).toHaveLength(1);
      expect(world.models.saves).toHaveLength(1);
      yield* world.update(revision, update(renamed(sketch, "Changed")));
      expect((yield* mirror.readDraft({ threadId: next })).workingFeatures).toEqual(base);
    }),
  );

  it.effect(
    "cold link starts the mesh first and prepares only verified inputs while it loads",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape, mirror } = world;
        onshape.table = SIZES;
        onshape.edit([...base, wordless("Pin")]);
        const variables = yield* Deferred.make<void>();
        const mesh = yield* Deferred.make<void>();
        const requested = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<CadMirror.PickInputs>();
        onshape.before = (path) => {
          if (path.endsWith(`/e/${ELEMENT}/variables`)) return Deferred.await(variables);
          if (path.endsWith("/gltf"))
            return Deferred.succeed(requested, undefined).pipe(
              Effect.andThen(Deferred.await(mesh)),
            );
          return Effect.void;
        };
        const opening = yield* mirror
          .importPartStudio({ threadId, url: URL, onlyIfEmpty: true }, undefined, (inputs) =>
            Deferred.succeed(ready, inputs).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(requested).pipe(Effect.timeout("2 seconds"));
        expect(onshape.calls.some(isTextRead)).toBe(false);
        expect(yield* Deferred.isDone(ready)).toBe(false);
        yield* Deferred.succeed(variables, undefined);
        const inputs = yield* Deferred.await(ready).pipe(Effect.timeout("2 seconds"));
        expect(inputs.source.microversionId).toBe(onshape.microversion);
        expect(inputs.variableTables[0]?.variables).toEqual(SIZES);
        expect(inputs.features.at(-1)).toEqual(wordless("Pin"));
        expect(new TextDecoder().decode(inputs.text!)).toContain(onshape.microversion);
        expect(onshape.calls.some(({ path }) => path.endsWith("/featurescript"))).toBe(true);
        expect(world.models.saves).toHaveLength(0);
        yield* Deferred.succeed(mesh, undefined);
        yield* Fiber.join(opening);
        expect(yield* mirror.sketchText({ threadId })).not.toBeNull();
        expect(onshape.calls.filter(isTextRead)).toHaveLength(1);
        expect(world.models.saves).toHaveLength(1);
      }),
  );

  it.effect(
    "cold link does not wait for sibling tabs or lose a size typed before they answer",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.onshape.table = SIZES;
        const others = yield* Deferred.make<void>();
        world.onshape.before = (path) =>
          path.endsWith(`/e/${OTHER_TAB}/variables`) ? Deferred.await(others) : Effect.void;
        const revision = yield* world.import().pipe(Effect.timeout("2 seconds"));
        expect((yield* world.draft).variableStudios[0]?.usedBy).toBeUndefined();
        const edit = change("width", "50 mm");
        const edited = yield* world.setValues(revision, edit);
        world.models.hooks.saved = [{ syncedThreadId: threadId, modelId: "model" }];
        const next = ThreadId.make("another");
        yield* world.mirror.importPartStudio({ threadId: next, url: URL });
        const namesKnown = (id: ThreadId) =>
          world.mirror.status({ threadId: id }).pipe(
            Stream.filter(({ copy }) => copy?.tableUsersKnown === true),
            Stream.runHead,
            Effect.timeout("2 seconds"),
          );
        const announced = yield* Effect.forkChild(namesKnown(threadId));
        yield* Deferred.succeed(others, undefined);
        yield* Fiber.join(announced);
        yield* namesKnown(next);
        const second = yield* world.mirror.readDraft({ threadId: next });
        expect(second.variableStudios[0]?.usedBy).toEqual(["Part Studio 2"]);
        expect(second.variableChanges).toEqual([]);
        const current = yield* world.draft;
        expect(current.variableStudios[0]?.usedBy).toEqual(["Part Studio 2"]);
        expect(current.variableChanges).toEqual([edit]);
        expect(current.revision).toBe(edited.revision);
      }),
  );

  it.effect.each(["/featurescript", "/featurescriptrepresentation"])(
    "cold link verifies Main before an account-wide refusal on %s",
    (endpoint) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { onshape } = world;
        onshape.edit([...base, wordless("Pin")]);
        let blocked = false;
        onshape.fails = ({ path }) => {
          blocked ||= path.endsWith(endpoint);
          return blocked ? new OnshapeBlockedError({ reason: "limited" }) : null;
        };
        const resume = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        onshape.before = (path) => {
          if (path.endsWith("/variables")) return Deferred.await(resume);
          if (path.endsWith("/gltf")) return Deferred.succeed(asked, undefined).pipe(Effect.asVoid);
          return Effect.void;
        };
        const opening = yield* Effect.forkChild(world.import());
        yield* Deferred.await(asked).pipe(Effect.timeout("2 seconds"));
        yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(opening);
        yield* world.mirror.sketchText({ threadId });
        expect(blocked).toBe(true);
        expect(world.models.saves).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("cold link never draws an empty list or a stale mesh when Main moves", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { onshape } = world;
      const requested = yield* Deferred.make<void>();
      onshape.before = (path) => {
        if (path.endsWith("/gltf"))
          return Deferred.succeed(requested, undefined).pipe(Effect.asVoid);
        if (path.endsWith("/variables") && onshape.microversion === version(1))
          return Deferred.await(requested).pipe(
            Effect.tap(() => Effect.sync(() => onshape.edit([]))),
          );
        return Effect.void;
      };
      onshape.status = (path) =>
        path.includes(`/m/${version(1)}/`) && path.endsWith("/gltf") ? 500 : 200;
      yield* world.import().pipe(Effect.timeout("2 seconds"));
      expect((yield* world.draft).baseFeatures).toEqual([]);
      expect(world.models.saves).toHaveLength(0);
      expect(
        onshape.calls.some(
          ({ path }) => path.includes(`/m/${version(2)}/`) && path.endsWith("/gltf"),
        ),
      ).toBe(false);
    }),
  );

  // A hidden comparison must still find the text used in the preview. A missed read
  // must be retried on return, without fetching a sibling's text a second time.
  it.effect("document drafts: retain each sketch source and recover missing text on return", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { mirror, onshape, fs } = world;
      onshape.edit([...base, wordless("Pin")]);
      yield* world.import();
      const first = yield* mirror.sketchText({ threadId });
      const source = (yield* world.draft).manifest!.source;
      const pick = (url: string, revision: number) =>
        mirror.importPartStudio(
          { threadId, url },
          { revision, during: (replace) => replace, picked: true },
        );
      const edit = yield* addFeature(mirror, "Left");
      const picked = yield* pick(URL.replace(ELEMENT, OTHER_TAB), edit.revision);
      const second = yield* mirror.sketchText({ threadId });
      assert.include(yield* fs.readFileString(second!), OTHER_TAB);
      assert.strictEqual(yield* mirror.sketchText({ threadId, source }), first);
      yield* fs.remove(first!);
      const other = yield* world.update(picked, update(renamed(sketch, "Second plate")));
      yield* pick(URL, other.revision);
      assert.strictEqual(yield* mirror.sketchText({ threadId }), first);
      assert.include(yield* fs.readFileString(first!), ELEMENT);
      assert.isTrue(yield* fs.exists(second!));
      assert.lengthOf(onshape.calls.filter(isTextRead), 3);
    }),
  );

  it.effect(
    "asks for the text of sketch references only when one lacks it, last, once a sync",
    () =>
      Effect.gen(function* () {
        const { onshape, mirror, fs, import: importMain } = yield* makeWorld;
        yield* importMain();
        assert.isNull(yield* mirror.sketchText({ threadId }));
        assert.isFalse(onshape.calls.some(isTextRead));

        onshape.edit([...base, wordless("Pin")]);
        yield* mirror.sync({ threadId });
        const first = yield* mirror.sketchText({ threadId });
        assert.include(yield* fs.readFileString(first!), onshape.microversion);
        assert.isTrue(isTextRead(onshape.calls.at(-1)!));
        yield* mirror.sync({ threadId });
        assert.strictEqual(onshape.calls.filter(isTextRead).length, 1);
        // The draft holds what Onshape listed, so nothing of the text can be sent.
        const { baseFeatures, workingFeatures } = yield* mirror.readDraft({ threadId });
        assert.deepEqual(baseFeatures.at(-1), wordless("Pin"));
        assert.deepEqual(workingFeatures, baseFeatures);

        // Opened again at the same version.
        yield* importMain();
        assert.strictEqual(yield* mirror.sketchText({ threadId }), first);
        assert.strictEqual(onshape.calls.filter(isTextRead).length, 1);

        onshape.edit([...base, wordless("Pin", "JFC")]);
        yield* mirror.sync({ threadId });
        const second = yield* mirror.sketchText({ threadId });
        assert.notStrictEqual(second, first);
        assert.isFalse(yield* fs.exists(first!));

        // Another tab at the same version of the document.
        yield* mirror.importPartStudio({ threadId, url: URL.replace(ELEMENT, OTHER_TAB) });
        const other = yield* mirror.sketchText({ threadId });
        assert.notStrictEqual(other, second);
        assert.include(yield* fs.readFileString(other!), OTHER_TAB);
      }),
  );

  it.effect("an import is complete when the text is refused or never comes", () =>
    Effect.gen(function* () {
      for (const how of ["refused", "blocked", "silent"] as const) {
        const { onshape, mirror, import: importMain } = yield* makeWorld;
        onshape.edit([...base, wordless("Pin")]);
        onshape.status = (path) =>
          how === "refused" && path.endsWith("/featurescriptrepresentation") ? 403 : 200;
        onshape.fails = (call) =>
          how === "blocked" && isTextRead(call)
            ? new OnshapeBlockedError({ reason: "blocked" })
            : null;
        onshape.before = (path) =>
          how === "silent" && path.endsWith("/featurescriptrepresentation")
            ? Effect.never
            : Effect.void;
        yield* importMain();
        assert.lengthOf((yield* mirror.readDraft({ threadId })).baseFeatures, base.length + 1);
        if (how !== "silent") assert.isNull(yield* mirror.sketchText({ threadId }));
      }
    }),
  );

  it.effect("status sees direct edits even when watching first failed", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.import();
      world.disk.watchesToRefuse = 1;
      const problems = yield* Queue.unbounded<string | null | undefined>();
      yield* world.mirror.status({ threadId }).pipe(
        Stream.runForEach(({ copy }) => Queue.offer(problems, copy?.workingFilesProblem)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(problems)).toBeNull();
      // Nothing else announces a change here, so only a working watch can report this edit.
      yield* Deferred.await(world.disk.watching).pipe(Effect.timeout("10 seconds"));
      yield* world.fs.writeFileString(world.workingPath, "{");
      expect(yield* Queue.take(problems).pipe(Effect.timeout("10 seconds"))).toMatch(/JSON/);
    }),
  );

  it.effect("status follows syncs, app edits and direct edits", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const reading = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      world.onshape.before = (path) =>
        path.endsWith("/tessellatededges")
          ? Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(proceed))
          : Effect.void;
      const labels = yield* Queue.unbounded<string>();
      const until = (label: string) =>
        Queue.take(labels).pipe(
          Effect.repeat({ until: (seen) => seen === label }),
          Effect.timeout("10 seconds"),
        );
      const subscriber = yield* world.mirror.status({ threadId }).pipe(
        Stream.runForEach(({ copy, syncing }) => {
          const state = syncing ? "syncing" : "idle";
          if (copy === null) return Queue.offer(labels, `${state} none`);
          const files = copy.workingFilesProblem === null ? "ok" : "problem";
          return Queue.offer(
            labels,
            `${state} r${copy.draftRevision} ${copy.operationCount} ${files}`,
          );
        }),
        Effect.forkChild,
      );
      yield* until("idle none");
      const importing = yield* Effect.forkChild(world.import());
      yield* Deferred.await(reading);
      yield* until("syncing none");
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(importing);
      yield* until("idle r1 0 ok");
      yield* world.update(1, update(renamed(extrude, "App")));
      yield* until("idle r2 1 ok");
      yield* world.editWorking((features) => features.slice(0, 3));
      yield* until("idle r3 2 ok");
      yield* world.fs.writeFileString(world.workingPath, "{");
      yield* until("idle r3 2 problem");
      yield* Fiber.interrupt(subscriber);
    }),
  );
});
