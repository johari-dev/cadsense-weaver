import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CadAssemblyStatus,
  type CadLocalError,
  type CadError,
  CadModelHeader,
  OnshapeBlockedError,
  OnshapeTooLargeError,
  type OnshapeCall,
  type OnshapeError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  OnshapeUserId,
  OnshapeVersionId,
  OnshapeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CadModels from "../models/CadModels.ts";
import { syntheticGlb, syntheticTessellation } from "../models/syntheticTessellation.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import { keyOf } from "./readAssembly.ts";

// A stand-in for Onshape's answers, with the real store and the real model worker behind it. The failures
// (R2.1 to R2.11 and R4.1 to R4.18) are in the lane's list for the service.

const id = (digit: string) => digit.repeat(24);
const [DOCUMENT, OTHER, WORKSPACE, VERSION] = ["d", "e", "9", "3"].map(id) as [
  string,
  string,
  string,
  string,
];
const SPARE = id("f");
const [ROBOT, SECOND, PLATE, ARM, MOTOR] = ["a", "b", "4", "5", "6"].map(id) as [
  string,
  string,
  string,
  string,
  string,
];
const linkTo = (tab: string) =>
  `https://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${tab}`;
/** Tabs that the assembly has nothing from. */
const [MORE, NEW] = [id("7"), id("8")];
const threadId = ThreadId.make("robot");
const accountId = OnshapeUserId.make(id("c"));

interface FakePiece {
  readonly name: string;
  readonly tab: string;
  /** What the assembly calls its part. */
  readonly partId?: string;
  readonly configuration?: string;
  /** From another document, at `VERSION`. */
  readonly isLinked?: boolean;
}
const robot: ReadonlyArray<FakePiece> = [
  { name: "Motor", tab: MOTOR, isLinked: true, configuration: "Teeth=12" },
  { name: "Left", tab: PLATE },
  { name: "Right", tab: PLATE },
  { name: "Arm", tab: ARM },
];
const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const makeOnshape = () => {
  const onshape = {
    signedIn: accountId,
    signedOut: false,
    budget: true,
    withSizes: false,
    /** Every save makes a new one. */
    now: id("1"),
    places: new Map<string, number[]>(),
    assemblies: { [ROBOT]: robot } as Record<string, ReadonlyArray<FakePiece>>,
    /** How long the part of a tab is, in meters. Another length is another shape. */
    lengths: {} as Record<string, number>,
    /** What the part of a tab is called now. */
    partIds: {} as Record<string, string>,
    calls: [] as Array<OnshapeCall>,
    thumbnail: new Uint8Array(),
    before: (_path: string, _query?: OnshapeCall["query"]): Effect.Effect<void> => Effect.void,
    fails: (_path: string, _query?: OnshapeCall["query"]): OnshapeError | null => null,
    status: (_path: string): number => 200,
    /** The version of a tab alone, as the list of tabs says it. None unless a test sets one. */
    tabVersions: {} as Record<string, string>,
    /** Its Part Studios as the list of tabs has them now, whether the robot uses them or not. */
    studios: [] as ReadonlyArray<string>,
    /** What holds the pieces of every assembly. Onshape says nothing of it unless a test does. */
    mates: undefined as ReadonlyArray<object> | undefined,
    mateStates: {} as Record<string, { featureStatus: string; inactive: boolean }>,
    /** What a tab is made of. */
    features: {} as Record<string, ReadonlyArray<object>>,
    /** Tabs that lack this level of detail, or every one, as a large imported one does. */
    unprepared: [] as ReadonlyArray<string>,
    lacks: "every",
  };
  const definition = (tab: string) => {
    const instances = onshape.assemblies[tab]!.map((piece) => ({
      id: piece.name,
      name: `${piece.name} <1>`,
      type: "Part",
      suppressed: false,
      partId: piece.partId ?? "PART",
      documentId: piece.isLinked ? OTHER : DOCUMENT,
      documentMicroversion: piece.isLinked ? id("2") : onshape.now,
      ...(piece.isLinked ? { documentVersion: VERSION } : {}),
      elementId: piece.tab,
      fullConfiguration: piece.configuration ?? "default",
    }));
    const place = { documentId: DOCUMENT, documentMicroversion: onshape.now, elementId: tab };
    const occurrences = instances.map((one) => ({
      path: [one.id],
      transform: onshape.places.get(one.id) ?? UNMOVED,
    }));
    const holds = onshape.mates && { features: onshape.mates, patterns: [] };
    return { rootAssembly: { ...place, ...holds, instances, occurrences }, subAssemblies: [] };
  };
  const shapeOf = (tab: string) =>
    syntheticTessellation([
      {
        id: onshape.partIds[tab] ?? "PART",
        size: [onshape.lengths[tab] ?? 0.1 + Number.parseInt(tab[0]!, 16) / 100, 0.08, 0.006],
        holes: 1,
        segments: 8,
        position: [0, 0, 0],
      },
    ]);
  const answer = (path: string) => {
    const tab = /\/e\/([0-9a-f]{24})/.exec(path)?.[1] ?? "";
    if (path.startsWith("/thumbnails/")) return { bytes: onshape.thumbnail };
    if (path.startsWith("/assemblies/") && path.endsWith("/features"))
      return {
        body: {
          isComplete: true,
          microversionSkew: false,
          sourceMicroversion: onshape.now,
          features: Object.keys(onshape.mateStates).map((featureId) => ({ featureId })),
          featureStates: onshape.mateStates,
        },
      };
    if (path.startsWith("/assemblies/")) return { body: definition(tab) };
    if (path.endsWith("/elements"))
      return {
        body: [
          ...[ROBOT, SECOND].map((one) => ({
            id: one,
            name: `Robot ${one[0]}`,
            elementType: "ASSEMBLY",
          })),
          ...(onshape.withSizes
            ? [{ id: MORE, name: "Sizes", elementType: "VARIABLESTUDIO" }]
            : []),
          ...onshape.studios.map((one) => ({ id: one, name: "Studio", elementType: "PARTSTUDIO" })),
          ...Object.entries(onshape.tabVersions).map(([one, microversionId]) => ({
            id: one,
            name: `Tab ${one[0]}`,
            microversionId,
          })),
        ],
      };
    if (path.endsWith("/variables"))
      return { body: [{ variableStudioReference: null, variables: [] }] };
    if (path.endsWith("/currentmicroversion")) return { body: { microversion: onshape.now } };
    if (path.endsWith("/features"))
      return { body: { isComplete: true, features: onshape.features[tab] ?? [] } };
    if (path.endsWith("/gltf")) return { bytes: syntheticGlb(shapeOf(tab).faces) };
    if (path.endsWith("/tessellatededges"))
      return { bytes: new TextEncoder().encode(JSON.stringify(shapeOf(tab).edges)) };
    return { body: [] };
  };
  const bridge = OnshapeBridge.OnshapeBridge.of({
    call: (call) =>
      Effect.gen(function* () {
        const { path } = call;
        onshape.calls.push(call);
        yield* onshape.before(path, call.query);
        const error = onshape.fails(path, call.query);
        if (error) return yield* error;
        const level = call.query?.["precomputedLevelOfDetail"];
        const isLacking = level !== undefined && [level, "every"].includes(onshape.lacks);
        if (isLacking && onshape.unprepared.some((tab) => path.includes(`/e/${tab}/`)))
          return {
            status: 404,
            headers: {},
            body: { message: "Could not find requested precomputed level of detail." },
          };
        const status = onshape.status(path);
        return { status, headers: {}, ...(status === 200 ? answer(path) : { body: {} }) };
      }),
    canReadAhead: () => onshape.budget,
    session: Stream.suspend(() =>
      Stream.make(
        onshape.signedOut
          ? { _tag: "signed-out" as const }
          : { _tag: "signed-in" as const, accountId: onshape.signedIn, name: "Someone" },
      ),
    ),
  });
  const shapeReads = () => onshape.calls.filter(({ path }) => path.endsWith("/gltf"));
  return { onshape, bridge, shapeReads };
};

/** Holds what the store does after it has recorded something, while it is set. */
let cleanupGate: Effect.Effect<void> = Effect.void;
/** Holds every shape before its file is built, while it is set, and counts them. */
let buildGate: Effect.Effect<void> = Effect.void;
let held = 0;
const layerHeldFiles = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      readDirectoryEntries: (folder, ...rest) =>
        Effect.suspend(() => cleanupGate).pipe(
          Effect.andThen(fs.readDirectoryEntries(folder, ...rest)),
        ),
    }),
  ),
);
const layerStore = CadModels.layer.pipe(
  Layer.provide(layerHeldFiles),
  Layer.provideMerge(AssetSigner.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cad-assemblies-test-" }),
  ),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeWorld = Effect.gen(function* () {
  const { onshape, bridge, shapeReads } = makeOnshape();
  const shapes = yield* CadModels.CadShapes;
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  let saving: Effect.Effect<void> = Effect.void;
  const context = yield* Effect.context<Layer.Services<typeof CadAssemblies.layer>>().pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          (to.includes("cad-assemblies/threads/") ? saving : Effect.void).pipe(
            Effect.andThen(fs.rename(from, to)),
          ),
      }),
    ),
    Effect.provideService(OnshapeBridge.OnshapeBridge, bridge),
    Effect.provideService(
      CadModels.CadShapes,
      CadModels.CadShapes.of({
        ...shapes,
        saveShape: (shape) =>
          Effect.suspend(() => ((held += 1), buildGate)).pipe(
            Effect.andThen(shapes.saveShape(shape)),
          ),
      }),
    ),
  );
  const fileOf = (modelId: string) => `${stateDir}/cad-models/${modelId}.cadm`;
  return {
    onshape,
    shapeReads,
    shapes,
    fs,
    fileOf,
    digest: yield* Digest.Digest,
    holdSave: Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      saving = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)));
      return { reached: Deferred.await(reached), release: Deferred.succeed(released, undefined) };
    }),
    holdCleanup: Effect.gen(function* () {
      const released = yield* Deferred.make<void>();
      cleanupGate = Deferred.await(released);
      const release = Effect.suspend(() => {
        cleanupGate = Effect.void;
        return Deferred.succeed(released, undefined);
      });
      yield* Effect.addFinalizer(() => release);
      return { release };
    }),
    /** Starts the service. A second time is as after a restart. */
    start: Effect.scope.pipe(
      Effect.flatMap((scope) =>
        Layer.buildWithScope(Layer.fresh(CadAssemblies.layer), scope).pipe(Effect.provide(context)),
      ),
      Effect.map(Context.get(CadAssemblies.CadAssemblies)),
    ),
    /** The pieces in the file that the thread's robot is drawn from. */
    drawn: Effect.gen(function* () {
      const { modelId } = yield* shapes.readAssembly({ threadId });
      return partsIn(yield* fs.readFile(fileOf(modelId)));
    }),
    /** How far that file reaches. */
    bounds: Effect.gen(function* () {
      const { modelId } = yield* shapes.readAssembly({ threadId });
      return headerIn(yield* fs.readFile(fileOf(modelId))).bounds;
    }),
  };
});
type World = Effect.Success<typeof makeWorld>;

const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(CadModelHeader));
const headerIn = (bytes: Uint8Array) => {
  const { byteOffset, byteLength } = bytes;
  const headerLength = new DataView(bytes.buffer, byteOffset, byteLength).getUint32(4, true);
  return decodeHeader(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
};
const partsIn = (bytes: Uint8Array) => headerIn(bytes).parts.map(({ partId }) => partId);

const statusOf = (assemblies: CadAssemblies.CadAssemblies["Service"], thread = threadId) =>
  assemblies.status({ threadId: thread }).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
/** Its state once nothing is being read any more. */
const settled = (assemblies: CadAssemblies.CadAssemblies["Service"], thread = threadId) =>
  assemblies.status({ threadId: thread }).pipe(
    Stream.filter((status) => status?.isLoading === false),
    Stream.runHead,
    Effect.map((status) => Option.getOrThrow(status)!),
  );
const reasonOf = <A, R>(effect: Effect.Effect<A, CadError | CadLocalError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "CadRequestError" ? error.reason : error._tag)),
  );

/** Moves the clock on in small steps, for a wait that begins at some time during `work`. */
const passTime = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    work,
    TestClock.adjust("1 second").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("50 millis"))),
      Effect.forever,
    ),
  );

const robotTest = <E>(name: string, test: (world: World) => Effect.Effect<void, E, Scope.Scope>) =>
  it.effect(name, () =>
    makeWorld.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(Layer.fresh(layerStore))),
  );
/** Holds the first call to a path that ends this way, until it is let go. */
const hold = Effect.fnUntraced(function* (onshape: World["onshape"], ending: string) {
  const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
  onshape.before = (path) =>
    path.endsWith(ending)
      ? Deferred.succeed(reached, undefined).pipe(
          Effect.flatMap((isFirst) => (isFirst ? Deferred.await(released) : Effect.void)),
        )
      : Effect.void;
  return { reached: Deferred.await(reached), release: Deferred.succeed(released, undefined) };
});

robotTest(
  "preload checks only the last opened robot once on startup and after a long pause",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const first = yield* world.start;
      yield* first.preload({});
      assert.isEmpty(onshape.calls);
      yield* first.open({ threadId, url: linkTo(ROBOT) });
      yield* settled(first);
      const other = ThreadId.make("latest");
      onshape.assemblies[SECOND] = [{ name: "Second", tab: ARM }];
      yield* first.open({ threadId: other, url: linkTo(SECOND) });
      const before = yield* settled(first, other);
      yield* first.sync({ threadId });
      yield* settled(first);
      onshape.calls.length = 0;
      const restarted = yield* world.start;
      yield* restarted.preload({});
      yield* TestClock.adjust("5 minutes");
      yield* restarted.preload({});
      assert.lengthOf(onshape.calls, 1);
      assert.isTrue(onshape.calls[0]!.path.endsWith("/currentmicroversion"));

      yield* TestClock.adjust("31 minutes");
      onshape.now = id("7");
      onshape.lengths[ARM] = 0.75;
      yield* restarted.preload({});
      assert.lengthOf(shapeReads(), 1);
      assert.include(shapeReads()[0]!.path, `/m/${onshape.now}/e/${ARM}/`);
      assert.lengthOf(onshape.calls, 7);
      assert.deepEqual(yield* statusOf(restarted, other), before);
      yield* TestClock.adjust("31 minutes");
      yield* restarted.preload({});
      assert.lengthOf(onshape.calls, 8);
      yield* TestClock.adjust("31 minutes");
      yield* restarted.preload({});
      assert.lengthOf(onshape.calls, 9);

      yield* restarted.open({ threadId: other, url: linkTo(SECOND) });
      const after = yield* settled(restarted, other);
      assert.notStrictEqual(after.robot?.modelId, before.robot?.modelId);
      assert.strictEqual(after.ref.microversionId, onshape.now);
      assert.lengthOf(shapeReads(), 1);
    }),
);

robotTest(
  "preload joins a pasted link through the definition and slow shape without opening a thread",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const service = yield* world.start;
      const url = linkTo(ROBOT);
      const list = yield* hold(onshape, `/e/${ROBOT}`);
      const work = yield* Effect.forkChild(service.preload({ url }));
      yield* list.reached;
      yield* service.preload({ url });
      assert.isNull(yield* statusOf(service));
      const slow = yield* hold(onshape, "/gltf");
      yield* list.release;
      yield* slow.reached;
      yield* TestClock.adjust("40 seconds");
      yield* service.preload({ url });
      assert.isNull(yield* statusOf(service));
      yield* service.open({ threadId, url });
      assert.isTrue((yield* statusOf(service))?.isLoading);
      yield* slow.release;
      yield* Fiber.join(work);
      assert.isTrue((yield* settled(service)).robot?.isWhole);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        1,
      );
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.endsWith("/elements")),
        1,
      );
      assert.lengthOf(shapeReads(), 3);
      assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    }),
);

robotTest("preload joins a definition still on its way six seconds after the click", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const service = yield* world.start;
    const url = linkTo(ROBOT);
    const list = yield* hold(onshape, `/e/${ROBOT}`);
    const work = yield* Effect.forkChild(service.preload({ url }));
    yield* list.reached;
    const check = yield* hold(onshape, "/currentmicroversion");
    const open = yield* Effect.forkChild(service.open({ threadId, url }));
    yield* check.reached;
    yield* check.release;
    yield* TestClock.adjust("6 seconds");
    yield* list.release;
    yield* Fiber.join(open);
    yield* Fiber.join(work);
    assert.isTrue((yield* settled(service)).robot?.isWhole);
    assert.lengthOf(
      onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
      1,
    );
  }),
);

robotTest("preload remembers the last robot's successful Sync across a restart", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const service = yield* world.start;
    yield* service.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(service);
    onshape.now = id("6");
    yield* service.preload({});
    onshape.now = id("7");
    yield* service.sync({ threadId });
    yield* settled(service);
    onshape.calls.length = 0;
    yield* TestClock.adjust("31 minutes");
    yield* service.preload({});
    assert.lengthOf(onshape.calls, 1);
    onshape.calls.length = 0;
    const restarted = yield* world.start;
    yield* restarted.preload({});
    assert.lengthOf(onshape.calls, 1);
  }),
);

robotTest(
  "preload discards old positions and geometry if the workspace moved before Open",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const service = yield* world.start;
      const url = linkTo(ROBOT);
      yield* service.preload({ url });
      assert.lengthOf(shapeReads(), 3);
      onshape.now = id("8");
      onshape.assemblies[ROBOT] = [{ name: "New", tab: ARM }];
      yield* service.open({ threadId, url });
      assert.strictEqual((yield* settled(service)).ref.microversionId, onshape.now);
      assert.deepEqual(yield* world.drawn, ["New"]);
      assert.lengthOf(shapeReads(), 4);
      yield* service.sync({ threadId });
      yield* settled(service);
      assert.lengthOf(shapeReads(), 4);
    }),
);

robotTest(
  "preload skips other accounts, signed out, low allowance and links without a workspace tab",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const service = yield* world.start;
      const url = linkTo(ROBOT);
      yield* service.open({ threadId, url });
      yield* settled(service);
      onshape.calls.length = 0;
      onshape.now = id("8");
      const restarted = yield* world.start;
      onshape.signedOut = true;
      yield* restarted.preload({});
      yield* restarted.preload({ url });
      onshape.signedOut = false;
      onshape.signedIn = OnshapeUserId.make(id("7"));
      yield* restarted.preload({});
      onshape.signedIn = accountId;
      yield* restarted.preload({ url: url.replace("/w/", "/v/") });
      yield* restarted.preload({ url: url.replace("cad.onshape.com", "elsewhere.example") });
      onshape.budget = false;
      yield* restarted.preload({});
      yield* restarted.preload({ url });
      assert.isEmpty(onshape.calls);
    }),
);

robotTest("preload gives up on a failed definition and Open can read it again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const service = yield* world.start;
    const url = linkTo(ROBOT);
    onshape.status = () => 404;
    yield* service.preload({ url });
    assert.lengthOf(onshape.calls, 1);
    onshape.status = () => 200;
    yield* service.open({ threadId, url });
    assert.isTrue((yield* settled(service)).robot?.isWhole);
  }),
);

robotTest("R2.1 R2.4 reads every shape once, and a bought one as it is", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    assert.isNull(yield* statusOf(assemblies));
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const { revision, assembly } = yield* assemblies.read({ threadId });
    assert.lengthOf(assembly.pieces, 4);
    const status = yield* settled(assemblies);
    assert.deepInclude(status, {
      name: "Robot a",
      url: linkTo(ROBOT),
      revision,
      shapes: ["ready", "ready", "ready"],
      stoppedBy: null,
      isDrawingBroken: false,
    });
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    assert.strictEqual(status.robot?.modelId, (yield* assemblies.readModel({ threadId })).modelId);
    const { now } = onshape;
    assert.sameMembers(
      shapeReads().map(({ path }) => path),
      [
        `/partstudios/d/${OTHER}/v/${VERSION}/e/${MOTOR}/gltf`,
        `/partstudios/d/${DOCUMENT}/m/${now}/e/${PLATE}/gltf`,
        `/partstudios/d/${DOCUMENT}/m/${now}/e/${ARM}/gltf`,
      ],
    );
    const ofMotor = onshape.calls.filter(({ path }) => path.includes(`/e/${MOTOR}`));
    assert.lengthOf(ofMotor, 3);
    for (const { query } of ofMotor) assert.strictEqual(query?.configuration, "Teeth=12");

    // Another thread, and the same one after a restart.
    const other = ThreadId.make("other");
    yield* assemblies.open({ threadId: other, url: linkTo(ROBOT) });
    assert.deepEqual((yield* settled(assemblies, other)).robot, status.robot);
    const restarted = yield* world.start;
    yield* restarted.sync({ threadId });
    assert.strictEqual((yield* settled(restarted)).revision, revision);
    assert.lengthOf(shapeReads(), 3);
  }),
);

robotTest("R2.1 two threads that ask at once wait for one read", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    const other = ThreadId.make("other");
    yield* Effect.forEach(
      [threadId, other],
      (one) => assemblies.open({ threadId: one, url: linkTo(ROBOT) }),
      { concurrency: 2 },
    );
    yield* settled(assemblies);
    assert.deepEqual((yield* settled(assemblies, other)).shapes, ["ready", "ready", "ready"]);
    assert.lengthOf(world.shapeReads(), 3);
  }),
);

robotTest(
  "R2.3 a shape that cannot be had stops no other, and is tried again with a sync",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      onshape.assemblies[ROBOT] = [...robot, { name: "Sketch", tab: SECOND }];
      const statuses: Record<string, number> = { [MOTOR]: 403, [SECOND]: 400 };
      onshape.status = (path) =>
        statuses[/partstudios.*\/e\/([0-9a-f]{24})/.exec(path)?.[1] ?? ""] ?? 200;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const status = yield* settled(assemblies);
      assert.deepEqual(status.shapes, ["failed", "ready", "ready", "empty"]);
      assert.isNull(status.stoppedBy);
      assert.deepEqual(yield* world.drawn, ["Left", "Right", "Arm"]);
      // Nothing tries on its own.
      assert.lengthOf(shapeReads(), 4);
      onshape.status = () => 200;
      yield* assemblies.sync({ threadId });
      assert.deepEqual((yield* settled(assemblies)).shapes, ["ready", "ready", "ready", "ready"]);
      assert.lengthOf(shapeReads(), 6);
      assert.lengthOf(yield* world.drawn, 5);
    }),
);

robotTest(
  "R2.5 R2.7 R4.5 what came before Onshape's limit stays, and only a sync goes on",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      onshape.assemblies[SECOND] = [{ name: "Other", tab: SPARE }];
      const other = ThreadId.make("other");
      yield* assemblies.open({ threadId: other, url: linkTo(SECOND) });
      yield* settled(assemblies, other);
      onshape.calls.length = 0;
      const limited = new OnshapeBlockedError({ reason: "limited", retryAfterSeconds: 60 });
      onshape.fails = (path) => (path.includes(PLATE) || shapeReads().length < 2 ? null : limited);
      onshape.before = (path) =>
        path.includes(ARM) || path.includes(MOTOR) ? Effect.sleep("1 minute") : Effect.void;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* assemblies.status({ threadId }).pipe(
        Stream.filter((status) => status?.shapes[1] === "ready"),
        Stream.runHead,
      );
      yield* TestClock.adjust("1 minute");
      const status = yield* settled(assemblies);
      assert.deepEqual(status.shapes, ["waiting", "ready", "waiting"]);
      assert.deepEqual(status.stoppedBy, limited);
      assert.deepEqual(yield* world.drawn, ["Left", "Right"]);

      const { length } = onshape.calls;
      const restarted = yield* world.start;
      const { isLoading, shapes, stoppedBy } = (yield* statusOf(restarted))!;
      assert.deepEqual({ isLoading, shapes }, { isLoading: false, shapes: status.shapes });
      assert.deepEqual(stoppedBy, limited);
      assert.lengthOf(onshape.calls, length);

      onshape.fails = () => null;
      onshape.before = () => Effect.void;
      yield* restarted.sync({ threadId });
      const after = yield* settled(restarted);
      assert.deepInclude(after, { shapes: ["ready", "ready", "ready"], stoppedBy: null });
      assert.lengthOf(
        shapeReads().filter(({ path }) => path.includes(PLATE)),
        1,
      );
      onshape.calls.length = 0;
      onshape.now = id("9");
      yield* restarted.preload({});
      assert.isTrue(onshape.calls.some(({ path }) => path.endsWith(`/e/${ROBOT}`)));
    }),
);

robotTest("R4.3 says once that Onshape does not answer, after trying again", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const silent = new OnshapeUnavailableError({ maybeSent: true });
    onshape.fails = (path) => (path.startsWith("/partstudios") ? silent : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const status = yield* passTime(settled(assemblies));
    // The first that never came could have been the only one.
    assert.deepEqual(status.shapes.toSorted(), ["failed", "waiting", "waiting"]);
    assert.deepEqual(status.stoppedBy, silent);
    assert.isNull(status.robot);
    assert.isAtMost(shapeReads().length, 9);

    // A short silence is not even noticed.
    const errors = [silent];
    onshape.fails = (path) => (path.endsWith("/gltf") && errors.pop()) || null;
    yield* assemblies.sync({ threadId });
    assert.deepInclude(yield* passTime(settled(assemblies)), {
      shapes: ["ready", "ready", "ready"],
      stoppedBy: null,
    });
  }),
);

robotTest("R2.10 draws a tab that lacks a level, and waits for no edges for long", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.unprepared = [PLATE];
    onshape.before = (path) =>
      path.endsWith(`/e/${ARM}/tessellatededges`) ? Effect.never : Effect.void;
    // By tolerance it takes too long, and another level is ready.
    onshape.lacks = "FINE";
    onshape.fails = (path, query) =>
      path.endsWith(`/e/${MOTOR}/tessellatededges`) || query?.["angleTolerance"] !== undefined
        ? new OnshapeUnavailableError({ maybeSent: true })
        : null;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const status = yield* passTime(settled(assemblies));
    assert.deepInclude(status, { shapes: ["ready", "ready", "ready"], stoppedBy: null });
    assert.deepEqual(status.robot?.missing, []);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);

    onshape.now = id("7");
    onshape.lacks = "every";
    onshape.fails = () => null;
    yield* assemblies.sync({ threadId });
    assert.deepEqual((yield* passTime(settled(assemblies))).shapes, ["ready", "ready", "ready"]);
  }),
);

// A failed fallback must neither discard the original download nor hide a parts limit.
for (const limited of [false, true]) {
  robotTest(
    limited
      ? "a failed fallback does not hide a later parts limit"
      : "a failed fallback does not discard a slow assembly shape",
    (world) =>
      Effect.gen(function* () {
        const { onshape, shapeReads } = world;
        const assemblies = yield* world.start;
        const started = yield* Deferred.make<void>();
        const limit = new OnshapeBlockedError({ reason: "limited" });
        onshape.unprepared = [PLATE];
        onshape.lacks = "FINE";
        onshape.before = (path, query) =>
          path.endsWith(`/e/${PLATE}/gltf`) && query?.["angleTolerance"]
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.sleep(71_692)))
            : Effect.void;
        onshape.fails = (path, query) => {
          if (query?.["precomputedLevelOfDetail"] === "MEDIUM")
            return new OnshapeUnavailableError({ maybeSent: true });
          return limited && path.startsWith("/parts/") && path.endsWith(PLATE) ? limit : null;
        };
        yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
        yield* Deferred.await(started);
        yield* TestClock.adjust("72 seconds");
        const status = yield* settled(assemblies);
        assert.lengthOf(
          shapeReads().filter(({ query }) => query?.["precomputedLevelOfDetail"] === "MEDIUM"),
          3,
        );
        if (limited) {
          assert.deepEqual(status.stoppedBy, limit);
          assert.equal(status.shapes[1], "waiting");
        } else {
          assert.isNull(status.stoppedBy);
          assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
        }
      }),
  );
}

robotTest("R2.11 a limit on the edges ends the load, and says so", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const limited = new OnshapeBlockedError({ reason: "limited" });
    // The linked source starts first. Waiting for its faces can hide the
    // refusal and let the local studios start when the tab list arrives.
    const stopped = yield* Deferred.make<void>();
    onshape.before = (path) => {
      if (path.endsWith("/elements")) return Deferred.await(stopped);
      if (path.endsWith(`/e/${MOTOR}/gltf`))
        return Effect.never.pipe(
          Effect.onInterrupt(() => Effect.asVoid(Deferred.succeed(stopped, undefined))),
        );
      return Effect.void;
    };
    onshape.fails = (path) => (path.endsWith("/tessellatededges") ? limited : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const { shapes, stoppedBy } = yield* settled(assemblies);
    assert.deepEqual(stoppedBy, limited);
    assert.notInclude(shapes, "failed");
    assert.lengthOf(world.shapeReads(), 1);
  }),
);

// Ways this can go wrong: a tab that did not change is read again; one that did shows its shape from before,
// also when only its own list says so; so does a tab that has something from another one; an answer that
// never came counts as the same; or what is known is lost, or asked for again, after a restart.
const importOf = (dependsOnBlob: boolean, more: ReadonlyArray<object> = []) => ({
  btType: "BTMFeature-134",
  featureId: "import",
  featureType: "importForeign",
  name: "Import 1",
  namespace: "",
  parameters: [
    { btType: "BTMParameterBoolean-144", parameterId: "dependsOnBlob", value: dependsOnBlob },
    { btType: "BTMParameterForeignId-146", parameterId: "foreignId", foreignId: id("6") },
    ...more,
  ],
});
const asPlain = { btType: "BTMFeature-134", featureId: "one", name: "One", namespace: "" };
const extrude = {
  ...asPlain,
  featureType: "extrude",
  parameters: [{ btType: "BTMParameterQuantity-147", parameterId: "depth", expression: "5 mm" }],
};

robotTest("R2.12 a sync reads only the tabs that changed, also after a restart", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
    onshape.features = { [ARM]: [importOf(false)] };
    /** Somebody saves, and only what is given here is new. Says what the sync read. */
    const syncAfter = Effect.fnUntraced(function* (
      now: string,
      service: typeof assemblies,
      versions = {},
    ) {
      onshape.now = id(now);
      Object.assign(onshape.tabVersions, versions);
      onshape.calls.length = 0;
      yield* service.sync({ threadId });
      const status = yield* settled(service);
      assert.deepEqual(status.shapes, ["ready", "ready", "ready"]);
      assert.deepEqual(status.robot?.missing, []);
      const of = (ending: string) =>
        onshape.calls
          .filter(({ path }) => path.endsWith(ending))
          .map(({ path }) => (path.includes(ARM) ? "arm" : "plate"));
      return { shapes: of("/gltf"), features: of("/features"), status };
    });
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const first = yield* settled(assemblies);
    assert.lengthOf(shapeReads(), 3);
    assert.deepEqual(
      onshape.calls.filter(({ path }) => path.endsWith("/features")),
      [],
    );

    onshape.lengths[PLATE] = 0.5;
    const second = yield* syncAfter("7", assemblies, { [PLATE]: "a2".repeat(12) });
    assert.deepInclude(second, { shapes: ["plate"], features: ["arm"] });
    assert.notStrictEqual(second.status.robot?.modelId, first.robot?.modelId);
    const later = yield* world.start;
    const third = yield* syncAfter("8", later);
    assert.deepInclude(third, { shapes: [], features: [] });
    assert.strictEqual(third.status.robot?.modelId, second.status.robot?.modelId);
    assert.deepInclude(yield* syncAfter("9", later), { shapes: [], features: [] });

    onshape.lengths[ARM] = 0.7;
    const last = yield* syncAfter("e", later, { [ARM]: "b2".repeat(12) });
    // The plate can have something from the arm, as long as nobody has asked.
    assert.deepInclude(last, { shapes: ["arm"], features: ["plate"] });
    assert.notStrictEqual(last.status.robot?.modelId, third.status.robot?.modelId);
  }),
);

for (const [what, features, status] of [
  ["has a part from another tab", [{ ...extrude, featureType: "importDerived" }], 200],
  ["has a custom feature", [{ ...extrude, namespace: "e1::m2" }], 200],
  [
    "has a sketch from another tab",
    [{ ...extrude, parameters: [{ btType: "BTMParameterReferencePartStudio-3302" }] }],
    200,
  ],
  ["has an import that follows its file", [importOf(true)], 200],
  [
    "has an import that follows its file, and names none",
    [{ ...importOf(true), parameters: importOf(true).parameters.slice(0, 1) }],
    200,
  ],
  [
    "has an import that does not say what it follows",
    [{ ...importOf(false), parameters: [] }],
    200,
  ],
  [
    "has an import with something unknown",
    [importOf(false, [{ btType: "BTMParameterNew-9", parameterId: "new" }])],
    200,
  ],
  ["does not say what it is made of", [extrude], 403],
] as const)
  robotTest(`R2.13 reads a tab again at the same version when it ${what}`, (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      // The plate is not in the list, so nobody can tell whether the arm has something from it.
      onshape.tabVersions = { [ARM]: "b1".repeat(12) };
      onshape.features = { [ARM]: features };
      onshape.status = (path) => (path.endsWith("/features") ? status : 200);
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const before = yield* settled(assemblies);
      let asked = 0;
      for (const now of ["7", "8"]) {
        onshape.now = id(now);
        onshape.lengths[ARM] = Number(now) / 10;
        onshape.calls.length = 0;
        yield* assemblies.sync({ threadId });
        const after = yield* settled(assemblies);
        assert.isTrue(shapeReads().some(({ path }) => path.includes(ARM)));
        asked += onshape.calls.filter(({ path }) => path.endsWith("/features")).length;
        assert.notStrictEqual(after.robot?.modelId, before.robot?.modelId);
      }
      // Once it is known, nobody has to ask again.
      assert.strictEqual(asked, status === 200 ? 1 : 2);
    }),
  );

// More ways: it counts as the same though another tab, which it can have something from, changed, came or went; though
// Onshape does not say the version of one, or leaves one out; or by the shape that it had among others since.
robotTest("R2.16 reads no tab again while nothing it can be made from has changed", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = {
      [PLATE]: "a1".repeat(12),
      [ARM]: "b1".repeat(12),
      [MORE]: "c1".repeat(12),
    };
    onshape.features = { [ARM]: [{ ...extrude, featureType: "importDerived" }] };
    const readsAfter = Effect.fnUntraced(function* (now: string, service: typeof assemblies) {
      onshape.now = id(now);
      onshape.calls.length = 0;
      yield* service.sync({ threadId });
      const { shapes, robot } = yield* settled(service);
      assert.deepEqual(shapes, ["ready", "ready", "ready"]);
      const reads = shapeReads().filter(({ path }) => path.includes(ARM)).length;
      return { reads, modelId: robot?.modelId, calls: onshape.calls.length };
    });
    yield* assemblies.preload({ url: linkTo(ROBOT) });
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const first = (yield* settled(assemblies)).robot?.modelId;
    // Only the assembly itself is another one now, as after a send that places a part.
    onshape.assemblies[ROBOT] = [...robot, { name: "Left 2", tab: ARM }];
    const second = yield* readsAfter("8", assemblies);
    assert.notStrictEqual(second.modelId, first);
    // The assembly and the list of tabs, and no word about any shape.
    assert.deepInclude(second, { reads: 0, calls: 2 });
    const later = yield* world.start;
    assert.strictEqual((yield* readsAfter("9", later)).reads, 0);

    const others: ReadonlyArray<readonly [what: string, now: string, happen: () => void]> = [
      ["changed", "2", () => (onshape.tabVersions[MORE] = "c2".repeat(12))],
      ["changed back", "3", () => (onshape.tabVersions[MORE] = "c1".repeat(12))],
      ["came", "4", () => (onshape.tabVersions[NEW] = "d1".repeat(12))],
      ["went", "5", () => delete onshape.tabVersions[NEW]],
      ["has no version", "6", () => (onshape.tabVersions[NEW] = " ")],
      ["still has none", "7", () => {}],
    ];
    let last = second.modelId;
    for (const [index, [what, now, happen]] of others.entries()) {
      happen();
      onshape.lengths[ARM] = 0.5 + index / 10;
      const { reads, modelId } = yield* readsAfter(now, assemblies);
      assert.strictEqual(reads, 1, what);
      assert.notStrictEqual(modelId, last, what);
      last = modelId;
    }
  }),
);

// Ways an assembly that is shown before it is confirmed can go wrong: it counts as confirmed; it lacks a part; the one from Onshape
// never replaces it, or not when only that shape differs; it is shown where nothing was yet; or a limit takes its parts away.
robotTest(
  "R2.20 shows the new assembly at once, with the shapes it most likely still has",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
      onshape.features = { [ARM]: [{ ...extrude, featureType: "importDerived" }] };
      // Nobody looks at anything yet, so the first one waits for all of it.
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const first = yield* settled(assemblies);

      const early = (revision: number) =>
        assemblies.status({ threadId }).pipe(
          Stream.filter((status) => status !== null && status.revision > revision),
          Stream.filter((status) => status!.robot?.revision === status!.revision),
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status)!),
        );
      /** Somebody changes a tab that the arm can be made from, and a send has placed a second plate. */
      const change = Effect.fnUntraced(function* (now: string, armLength: number) {
        onshape.now = id(now);
        onshape.tabVersions[MORE] = `c${now}`.repeat(12);
        onshape.assemblies[ROBOT] = [...robot, { name: `Plate ${now}`, tab: PLATE }];
        onshape.lengths[ARM] = armLength;
        const held = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
        const before = (yield* statusOf(assemblies))!;
        yield* assemblies.sync({ threadId });
        const shown = yield* early(before.revision);
        assert.isTrue(shown.isLoading);
        assert.strictEqual(shown.shapes[2], "waiting");
        assert.deepInclude(shown.robot, { isWhole: false, missing: [] });
        assert.include(yield* world.drawn, `Plate ${now}`);
        assert.include(yield* world.drawn, "Arm");
        return { held, shown };
      });

      const { lengths } = onshape;
      const same = yield* change("7", lengths[ARM] ?? 0.1 + 5 / 100);
      assert.notStrictEqual(same.shown.robot?.modelId, first.robot?.modelId);
      yield* same.held.release;
      const confirmed = yield* settled(assemblies);
      // It was just so, and nothing changes on the screen.
      const { isUnconfirmed, ...early_ } = same.shown.robot!;
      assert.isTrue(isUnconfirmed);
      assert.deepEqual(confirmed.robot, { ...early_, isWhole: true });

      const other = yield* change("8", 0.7);
      yield* other.held.release;
      const corrected = yield* settled(assemblies);
      assert.isTrue(corrected.robot?.isWhole);
      assert.strictEqual(corrected.robot?.revision, corrected.revision);
      assert.notStrictEqual(corrected.robot?.modelId, other.shown.robot?.modelId);

      // Onshape's limit ends it before the arm is confirmed. It stays in the picture, and is not called loaded.
      const stopped = yield* change("9", 0.9);
      onshape.fails = (path) =>
        path.includes("/partstudios/") ? new OnshapeBlockedError({ reason: "limited" }) : null;
      yield* assemblies.sync({ threadId });
      yield* stopped.held.release;
      const end = yield* settled(assemblies);
      assert.strictEqual(end.shapes[2], "waiting");
      assert.isFalse(end.isLoading);
      assert.isNotNull(end.stoppedBy);
      assert.isFalse(end.robot?.isWhole);
      assert.include(yield* world.drawn, "Arm");
      // Also when it is put together anew after a restart.
      const extra = yield* extraOf(world, ["new-1"]);
      yield* (yield* world.start).drawWith({ threadId, on: onTab(ROBOT), extra });
      assert.include(yield* world.drawn, "Arm");
    }),
);

robotTest(
  "R2.23 shows a changed tab as a send has seen it, until Onshape says what it is",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
      // What the send has seen on the branch is a plate that is longer than anything else.
      onshape.lengths[PLATE] = 0.33;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* settled(assemblies);
      const branch = (yield* assemblies.read({ threadId })).assembly;
      const seen = (yield* assemblies.shapeOf({ threadId, source: branch.sources[1]! }))!;
      onshape.now = id("5");
      onshape.tabVersions[PLATE] = "a0".repeat(12);
      onshape.lengths[PLATE] = 0.12;
      yield* assemblies.sync({ threadId });
      const first = yield* settled(assemblies);
      const { sources, ref } = (yield* assemblies.read({ threadId })).assembly;
      const { elementId } = sources[1]!;
      const expectAt = (version: string) =>
        assemblies.expectShape({
          threadId,
          tab: { ...ref, elementId, microversionId: OnshapeMicroversionId.make(version) },
          modelId: seen,
        });
      const plateNow = () =>
        assemblies.shapeOf({
          threadId,
          source: { ...sources[1]!, microversionId: OnshapeMicroversionId.make(onshape.now) },
        });
      yield* expectAt(id("7"));

      onshape.now = id("7");
      onshape.tabVersions[PLATE] = "a2".repeat(12);
      onshape.lengths[PLATE] = 0.5;
      const held = yield* hold(onshape, `/m/${onshape.now}/e/${PLATE}/gltf`);
      yield* assemblies.sync({ threadId });
      yield* held.reached;
      const shown = (yield* statusOf(assemblies))!;
      assert.deepInclude(shown, { isLoading: true });
      assert.strictEqual(shown.robot?.revision, shown.revision);
      assert.isFalse(shown.robot?.isWhole);
      assert.notStrictEqual(shown.robot?.modelId, first.robot?.modelId);
      const lengthOf = (bounds: {
        readonly min: ReadonlyArray<number>;
        max: ReadonlyArray<number>;
      }) => bounds.max[0]! - bounds.min[0]!;
      // Both plates are drawn, and as they were seen: nothing else is that long.
      assert.closeTo(lengthOf(yield* world.bounds), 0.33, 1e-6);
      assert.includeMembers(yield* world.drawn, ["Left", "Right"]);
      // It is only looked at, and never taken for what Onshape has.
      assert.isNull(yield* plateNow());
      yield* held.release;
      const end = yield* settled(assemblies);
      assert.isTrue(end.robot?.isWhole);
      assert.closeTo(lengthOf(yield* world.bounds), 0.5, 1e-6);
      const confirmed = yield* plateNow();
      assert.isNotNull(confirmed);
      assert.notStrictEqual(confirmed, seen);

      // The next change to it is another one, which nobody has seen.
      onshape.now = id("8");
      onshape.tabVersions[PLATE] = "a3".repeat(12);
      onshape.lengths[PLATE] = 0.6;
      const next = yield* hold(onshape, `/m/${onshape.now}/e/${PLATE}/gltf`);
      yield* assemblies.sync({ threadId });
      yield* next.reached;
      assert.deepEqual((yield* statusOf(assemblies))!.robot, end.robot);
      yield* next.release;
      yield* settled(assemblies);

      // One cut off by the next change shows nothing of the version that it was expected for.
      yield* expectAt(id("9"));
      onshape.now = id("9");
      onshape.tabVersions[PLATE] = "a4".repeat(12);
      const cut = yield* hold(onshape, `/m/${onshape.now}/e/${PLATE}/gltf`);
      yield* assemblies.sync({ threadId });
      yield* cut.reached;
      onshape.now = id("2");
      onshape.tabVersions[PLATE] = "a5".repeat(12);
      onshape.lengths[PLATE] = 0.7;
      const last = yield* hold(onshape, `/m/${onshape.now}/e/${PLATE}/gltf`);
      yield* assemblies.sync({ threadId });
      yield* last.reached;
      const during = (yield* statusOf(assemblies))!;
      assert.notStrictEqual(during.robot?.revision, during.revision);
      yield* last.release;
      yield* settled(assemblies);
      assert.closeTo(lengthOf(yield* world.bounds), 0.7, 1e-6);
    }),
);

robotTest("R2.24 is not confirmed before all of it is, though a part of it has come", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
    const derived = [{ ...extrude, featureType: "importDerived" }];
    onshape.features = { [PLATE]: derived, [ARM]: derived };
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    onshape.now = id("7");
    onshape.tabVersions[MORE] = "c1".repeat(12);
    onshape.lengths[PLATE] = 0.5;
    const held = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
    yield* assemblies.sync({ threadId });
    yield* held.reached;
    const half = yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes[1] === "ready"),
      Stream.runHead,
      Effect.map((status) => Option.getOrThrow(status)!),
    );
    // The new plate is here, and the picture still has the old one.
    assert.isTrue(half.robot?.isUnconfirmed);
    assert.strictEqual(half.robot?.revision, half.revision);
    yield* held.release;
    assert.notProperty((yield* settled(assemblies)).robot, "isUnconfirmed");
  }),
);

robotTest("R2.25 keeps what is on screen when nothing likely has the part", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [ARM]: "b1".repeat(12), [MORE]: "c1".repeat(12) };
    onshape.features = { [ARM]: [{ ...extrude, featureType: "importDerived" }] };
    onshape.assemblies[ROBOT] = [{ name: "Arm", tab: ARM }];
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    // The part it is made from is another one now, and so the arm has another id.
    onshape.now = id("7");
    onshape.tabVersions[MORE] = "c2".repeat(12);
    onshape.partIds[ARM] = "NEW";
    onshape.assemblies[ROBOT] = [{ name: "Arm", tab: ARM, partId: "NEW" }];
    const held = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
    yield* assemblies.sync({ threadId });
    yield* held.reached;
    assert.deepEqual((yield* statusOf(assemblies))!.robot, before.robot);
    assert.deepEqual(yield* world.drawn, ["Arm"]);
    yield* held.release;
    const after = yield* settled(assemblies);
    assert.strictEqual(after.robot?.revision, after.revision);
    assert.deepEqual(after.robot?.missing, []);
  }),
);

// Ways a second sync can go wrong while the first still reads: what it has waited for is asked for again; the first goes on
// although there is something newer; a shape that could not be had is not tried again; or the assembly never ends loading.
robotTest("R2.17 a sync joins one that is reading the same state, and no other", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const first = yield* hold(onshape, `/e/${ARM}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* first.reached;
    const { revision } = (yield* statusOf(assemblies))!;
    const reads = () => shapeReads().filter(({ path }) => path.includes(ARM)).length;
    yield* assemblies.sync({ threadId });
    yield* assemblies.sync({ threadId });
    assert.strictEqual(reads(), 1);
    yield* first.release;
    const joined = yield* settled(assemblies);
    assert.deepEqual(joined.shapes, ["ready", "ready", "ready"]);
    assert.strictEqual(joined.revision, revision);
    assert.strictEqual(joined.robot?.revision, revision);
    assert.strictEqual(reads(), 1);

    onshape.now = id("7");
    const second = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
    yield* assemblies.sync({ threadId });
    yield* second.reached;
    // Somebody saves while it reads.
    onshape.now = id("8");
    onshape.lengths[ARM] = 0.7;
    yield* assemblies.sync({ threadId });
    yield* second.release;
    const newer = yield* settled(assemblies);
    assert.strictEqual(newer.ref.microversionId, onshape.now);
    assert.isNotNull(newer.robot);
    assert.notStrictEqual(newer.robot?.modelId, joined.robot?.modelId);
  }),
);

robotTest("Q a joining Sync supersedes an older open and keeps Cancel by revision", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const shape = yield* hold(onshape, `/e/${ARM}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT), openingId: "chat" });
    yield* shape.reached;
    const revision = yield* revisionOf(assemblies);
    const list = yield* hold(onshape, `/e/${ROBOT}`);
    const reopen = yield* Effect.forkChild(
      Effect.result(assemblies.open({ threadId, url: linkTo(ROBOT) })),
    );
    yield* list.reached;
    yield* assemblies.sync({ threadId, seen: revision });
    yield* assemblies.cancel({ threadId, openingId: "chat" });
    yield* list.release;
    yield* Fiber.join(reopen);
    assert.strictEqual(yield* revisionOf(assemblies), revision);
    assert.lengthOf(
      shapeReads().filter(({ path }) => path.includes(ARM)),
      1,
    );
    yield* assemblies.cancel({ threadId, revision });
    yield* shape.release;
    assert.isNull(yield* statusOf(assemblies));
    assert.isNull(yield* statusOf(yield* world.start));
  }),
);

robotTest("R2.21 a sync joins no load that a limit has ended, though it still builds", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const builds = yield* holdBuilds(world);
    const limited = new OnshapeBlockedError({ reason: "limited" });
    const asking = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    // The sixth reply waits until five builds and another read are in flight. Only the
    // interrupted read tells us that the loader has actually acted on the limit.
    onshape.before = (path) => {
      if (!path.endsWith("/gltf") || shapeReads().length <= 5) return Effect.void;
      if (shapeReads().length === 6) return Effect.andThen(builds.until(5), Deferred.await(asking));
      return Deferred.succeed(asking, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.asVoid(Deferred.succeed(stopped, undefined))),
      );
    };
    onshape.fails = (path) => (path.endsWith("/gltf") && held >= 5 ? limited : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* Deferred.await(stopped);
    onshape.before = () => Effect.void;
    // Nothing is asked for any more, and what came before the limit waits to be built.
    assert.deepInclude(yield* statusOf(assemblies), { isLoading: true, stoppedBy: null });
    onshape.fails = () => null;
    yield* assemblies.sync({ threadId });
    yield* builds.release;
    const status = yield* settled(assemblies);
    assert.isNull(status.stoppedBy);
    assert.deepEqual(new Set(status.shapes), new Set(["ready"]));
  }),
);

robotTest("Q Sync retries a broken drawing even while the load is still running", (world) =>
  Effect.gen(function* () {
    const { onshape, fs, fileOf } = world;
    const assemblies = yield* world.start;
    const held = yield* hold(onshape, `/e/${ARM}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    const extra = yield* extraOf(world, ["new-1"]);
    const folder = fileOf("").replace(/cad-models.*$/, "cad-assemblies/threads");
    yield* fs.rename(folder, `${folder}-away`);
    yield* fs.writeFileString(folder, "in the way");
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    assert.isTrue((yield* statusOf(assemblies))!.isDrawingBroken);
    yield* fs.remove(folder);
    yield* fs.rename(`${folder}-away`, folder);
    yield* assemblies.sync({ threadId });
    assert.isFalse((yield* statusOf(assemblies))!.isDrawingBroken);
    yield* held.release;
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-1"]);
  }),
);

robotTest("a shared edit waits for the opening table once, independently of shapes", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const builds = yield* holdBuilds(world);
    onshape.withSizes = true;
    const table = yield* hold(onshape, `/e/${MORE}/variables`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* table.reached;
    const pending = yield* assemblies
      .read({ threadId, waitForSizes: true })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const first = yield* assemblies.read({ threadId });
    assert.strictEqual(first.sizes, "loading");
    assert.isUndefined(pending.pollUnsafe());
    yield* table.release;
    const ready = yield* Fiber.join(pending);
    assert.strictEqual(ready.revision, first.revision);
    assert.isUndefined(ready.sizes);
    assert.strictEqual(ready.studios?.[0]?.elementId, MORE);
    assert.lengthOf(
      onshape.calls.filter(({ path }) => path.endsWith("/variables")),
      1,
    );
    assert.isTrue((yield* statusOf(assemblies))?.isLoading);
    yield* builds.release;
  }),
);

robotTest("cancelling before the size request starts releases a waiting shared edit", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.withSizes = true;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT), openingId: "chat" });
    const pending = yield* reasonOf(assemblies.read({ threadId, waitForSizes: true })).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.isUndefined(pending.pollUnsafe());
    yield* assemblies.cancel({ threadId, openingId: "chat" });
    assert.isFalse(onshape.calls.some(({ path }) => path.endsWith("/variables")));
    yield* Effect.yieldNow;
    assert.isDefined(pending.pollUnsafe());
    assert.strictEqual(yield* Fiber.join(pending), "no-assembly");
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true)),
);

robotTest("a shared edit sees incomplete sizes when the opening table times out", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.withSizes = true;
    const table = yield* hold(onshape, `/e/${MORE}/variables`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* table.reached;
    const pending = yield* assemblies
      .read({ threadId, waitForSizes: true })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual((yield* Fiber.join(pending)).sizes, "incomplete");
  }),
);

robotTest("Q Sync retries incomplete shared sizes while shapes are still coming", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const arm = yield* hold(onshape, `/e/${ARM}/gltf`);
    onshape.withSizes = true;
    onshape.status = (path) => (path.endsWith("/variables") ? 404 : 200);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* arm.reached;
    yield* assemblies.read({ threadId }).pipe(
      Effect.repeat({
        until: ({ sizes }) => sizes !== "loading",
        schedule: Schedule.spaced("5 millis"),
      }),
      TestClock.withLive,
    );
    assert.strictEqual((yield* assemblies.read({ threadId })).sizes, "incomplete");
    onshape.status = () => 200;
    yield* assemblies.sync({ threadId });
    yield* arm.release;
    yield* settled(assemblies);
    assert.deepEqual((yield* assemblies.read({ threadId })).studios, [
      { elementId: OnshapeElementId.make(MORE), name: "Sizes", variables: [] },
    ]);
  }),
);

robotTest("R2.22 a sync joins no load that asks for somebody else", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const held = yield* hold(onshape, `/e/${ARM}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    onshape.signedIn = OnshapeUserId.make(id("7"));
    yield* assemblies.sync({ threadId });
    yield* held.release;
    yield* settled(assemblies);
    const last = shapeReads().filter(({ path }) => path.includes(ARM));
    assert.deepEqual(
      last.map((call) => call.accountId),
      [accountId, onshape.signedIn],
    );
  }),
);

robotTest("R2.18 a sync tries a shape again that failed while the others still arrive", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const held = yield* hold(onshape, `/e/${ARM}/gltf`);
    onshape.fails = (path) =>
      path.includes(PLATE) && path.includes("/partstudios/")
        ? new OnshapeTooLargeError({ limitBytes: 1 })
        : null;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes[1] === "failed"),
      Stream.runHead,
    );
    onshape.fails = () => null;
    onshape.calls.length = 0;
    yield* assemblies.sync({ threadId });
    yield* held.release;
    assert.deepEqual((yield* settled(assemblies)).shapes, ["ready", "ready", "ready"]);
    assert.isTrue(shapeReads().some(({ path }) => path.includes(PLATE)));
  }),
);

robotTest("R2.15 takes no version that Onshape could not have given", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: " ", [ARM]: "b1".repeat(12) };
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    onshape.now = id("7");
    yield* assemblies.sync({ threadId });
    assert.strictEqual((yield* settled(assemblies)).name, "Robot a");
    // The plate again, and not the arm, whose version is a real one.
    assert.lengthOf(shapeReads(), 4);
    assert.include(shapeReads().at(-1)?.path, PLATE);
  }),
);

robotTest("R2.14 reads every tab again when Onshape does not list the tabs", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    onshape.now = id("7");
    onshape.status = (path) => (path.endsWith("/elements") ? 403 : 200);
    yield* assemblies.sync({ threadId });
    yield* settled(assemblies);
    // All but the motor, which is fixed at its version.
    assert.lengthOf(shapeReads(), 5);
  }),
);

robotTest("R2.9 R4.1 the robot from before stays whole until all of the new one is here", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    // Somebody makes the plate longer, and it is another part from now on.
    onshape.now = id("7");
    onshape.lengths[PLATE] = 0.5;
    onshape.partIds[PLATE] = "NEW";
    onshape.assemblies[ROBOT] = robot.map((piece) =>
      piece.tab === PLATE ? { ...piece, partId: "NEW" } : piece,
    );
    const held = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
    yield* assemblies.sync({ threadId });
    yield* held.reached;
    const during = yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes[1] === "ready"),
      Stream.runHead,
      Effect.map((status) => Option.getOrThrow(status)!),
    );
    assert.isTrue(during.isLoading);
    assert.deepEqual(during.shapes, ["ready", "ready", "waiting"]);
    assert.isAbove(during.revision, before.revision);
    assert.deepEqual(during.robot, before.robot);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    yield* held.release;
    const after = yield* settled(assemblies);
    assert.deepEqual(after.shapes, ["ready", "ready", "ready"]);
    assert.strictEqual(after.robot?.revision, after.revision);
    assert.notStrictEqual(after.robot?.modelId, before.robot?.modelId);
    assert.deepEqual(after.robot?.missing, []);
    assert.lengthOf(yield* world.drawn, 4);
    // The motor is fixed at its version, so it was not read again.
    assert.lengthOf(shapeReads(), 5);

    // With a limit in the middle, the robot of before is still better than half of a new one.
    onshape.now = id("8");
    const limited = new OnshapeBlockedError({ reason: "limited" });
    onshape.fails = (path) => (path.includes(`/e/${ARM}/gltf`) ? limited : null);
    yield* assemblies.sync({ threadId });
    const stopped = yield* settled(assemblies);
    assert.deepEqual(stopped.stoppedBy, limited);
    assert.deepEqual(stopped.robot, after.robot);
    assert.isAbove(stopped.revision, after.revision);
  }),
);

robotTest("R3.2 R4.2 names a piece whose part Onshape does not draw, also after a sync", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.assemblies[ROBOT] = [...robot, { name: "Ghost", tab: PLATE, partId: "GONE" }];
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    assert.deepEqual((yield* settled(assemblies)).robot?.missing, ["Ghost"]);
    // Another version with the very same shapes.
    onshape.now = id("7");
    yield* assemblies.sync({ threadId });
    const { robot: drawn, revision } = yield* settled(assemblies);
    assert.deepEqual(drawn?.missing, ["Ghost"]);
    assert.strictEqual(drawn?.revision, revision);
  }),
);

robotTest(
  "R2.6 R4.4 R4.7 an answer for the assembly from before never lands in the next",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      const other = id("8");
      onshape.assemblies[SECOND] = [{ name: "Only", tab: other }];
      const held = yield* hold(onshape, `/e/${MOTOR}/gltf`);
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* held.reached;
      yield* assemblies.status({ threadId }).pipe(
        Stream.filter((status) => status?.shapes.join() === "waiting,ready,ready"),
        Stream.runHead,
      );
      const next = yield* hold(onshape, `/e/${other}/gltf`);
      // Two clicks at once, and the last one counts.
      yield* Effect.all(
        [assemblies.sync({ threadId }), assemblies.open({ threadId, url: linkTo(SECOND) })],
        { concurrency: 2 },
      );
      yield* held.release;
      yield* next.reached;
      // Nothing of the new one is here yet, and the old one is not shown for it.
      assert.isNull((yield* statusOf(assemblies))!.robot);
      assert.strictEqual(yield* reasonOf(assemblies.readModel({ threadId })), "no-model");
      yield* next.release;
      const status = yield* settled(assemblies);
      assert.deepInclude(status, { name: "Robot b", shapes: ["ready"] });
      assert.deepEqual(yield* world.drawn, ["Only"]);
      yield* Effect.yieldNow;
      assert.deepEqual(yield* statusOf(assemblies), status);
    }),
);

robotTest("R2.8 R4.6 a robot is put together once, from all of its parts", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const kinds = Array.from({ length: 12 }, (_, at) => `f${at.toString(16)}`.padEnd(24, "0"));
    onshape.assemblies[ROBOT] = kinds.map((tab) => ({ name: tab, tab }));
    kinds.forEach((tab, at) => (onshape.lengths[tab] = 0.1 + at / 50));
    const robots = new Set<string>();
    const watching = yield* assemblies.status({ threadId }).pipe(
      Stream.tap((status) => Effect.sync(() => status?.robot && robots.add(status.robot.modelId))),
      Stream.filter((status) => status?.isLoading === false),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* Fiber.join(watching);
    assert.strictEqual(robots.size, 1);
    assert.lengthOf(yield* world.drawn, 12);
  }),
);

// Ways this can go wrong: a robot is shown before all of it is here, such as when something is placed on it
// meanwhile or after a restart; one part that never comes keeps the others away, or the wait has no end; an
// Onshape that is gone is asked for every part all the same; what was cancelled comes back, now or after a
// restart, or takes away a robot that was on screen, or has to be read again.
robotTest("P1.1 shows nothing of a robot before all of it is here", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    const held = yield* hold(world.onshape, `/e/${MOTOR}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes.join() === "waiting,ready,ready"),
      Stream.runHead,
    );
    const extra = yield* extraOf(world, ["new-1"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    assert.isNull((yield* statusOf(assemblies))!.robot);
    assert.strictEqual(yield* reasonOf(assemblies.readModel({ threadId })), "no-model");
    yield* held.release;
    const { robot: whole } = yield* settled(assemblies);
    assert.isTrue(whole?.isWhole);
    assert.deepEqual(placedIn({ robot: whole }), ["new-1"]);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm", "new-1"]);
  }),
);

// The thumbnail can block a load, leak into another opening, be requested for every update, or fail the model.
// A restart with one changed tab must keep the old model on screen and fetch only the new shape.
const smallPicture = `/thumbnails/d/${DOCUMENT}/w/${WORKSPACE}/e/${ROBOT}/s/300x300`;
robotTest("P1.14 one picture while loading, then the kept model across a one-tab change", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
    onshape.features = { [ARM]: [importOf(false)] };
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    onshape.thumbnail = Uint8Array.from(Buffer.from(png, "base64"));
    const held = yield* hold(onshape, `/e/${PLATE}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    const { revision } = yield* assemblies.read({ threadId });
    const picture = assemblies.readThumbnail({ threadId, revision });
    assert.isNull(yield* assemblies.readThumbnail({ threadId, revision: revision - 1 }));
    assert.deepEqual(
      yield* Effect.all([picture, picture], { concurrency: 2 }),
      Array(2).fill(`data:image/png;base64,${png}`),
    );
    assert.deepEqual(
      onshape.calls.filter(({ path }) => path.startsWith("/thumbnails/")),
      [
        {
          route: "read",
          method: "GET",
          accountId,
          path: smallPicture,
          accept: "image/*",
          query: { skipDefaultImage: "true", rejectEmpty: "true" },
        },
      ],
    );
    yield* held.release;
    const first = (yield* settled(assemblies)).robot!;
    assert.isNull(yield* picture);

    onshape.calls.length = 0;
    const restarted = yield* world.start;
    assert.equal((yield* restarted.readModel({ threadId })).modelId, first.modelId);
    assert.isEmpty(onshape.calls);
    onshape.now = id("7");
    onshape.tabVersions[PLATE] = "a2".repeat(12);
    onshape.lengths[PLATE] = 0.5;
    const changed = yield* hold(onshape, `/e/${PLATE}/gltf`);
    yield* restarted.open({ threadId, url: linkTo(ROBOT) });
    yield* changed.reached;
    const during = (yield* statusOf(restarted))!;
    assert.isTrue(during.isLoading);
    assert.equal((yield* restarted.readModel({ threadId })).modelId, first.modelId);
    assert.isNull(yield* restarted.readThumbnail({ threadId, revision: during.revision }));
    yield* changed.release;
    const after = (yield* settled(restarted)).robot!;
    assert.isTrue(after.isWhole);
    assert.notEqual(after.modelId, first.modelId);
    assert.deepEqual(
      shapeReads().map(({ path }) => path),
      [`/partstudios/d/${DOCUMENT}/m/${onshape.now}/e/${PLATE}/gltf`],
    );
    assert.isFalse(onshape.calls.some(({ path }) => path.startsWith("/thumbnails/")));
  }),
);

robotTest("P1.15 a late thumbnail cannot hold up the model or replace it", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    const held = yield* hold(world.onshape, "/gltf");
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    const { revision } = yield* assemblies.read({ threadId });
    const late = yield* hold(world.onshape, smallPicture);
    world.onshape.thumbnail = Uint8Array.of(255, 216, 255, 224);
    const picture = yield* Effect.forkChild(assemblies.readThumbnail({ threadId, revision }));
    yield* late.reached;
    yield* held.release;
    assert.isTrue((yield* settled(assemblies)).robot?.isWhole);
    yield* late.release;
    assert.isNull(yield* Fiber.join(picture));
  }),
);

robotTest("P1.2 one part that never comes is left out, and says why", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const last = id("8");
    onshape.assemblies[ROBOT] = [...robot, { name: "Last", tab: last }];
    const silent = new OnshapeUnavailableError({ maybeSent: true });
    for (const [isHanging, now] of [
      [true, "1"],
      [false, "7"],
    ] as const) {
      onshape.now = id(now);
      onshape.before = (path) =>
        isHanging && path.endsWith(`/e/${ARM}/gltf`) ? Effect.never : Effect.void;
      onshape.fails = (path) => (path.endsWith(`/e/${ARM}/gltf`) ? silent : null);
      const thread = ThreadId.make(`robot ${now}`);
      yield* assemblies.open({ threadId: thread, url: linkTo(ROBOT) });
      const status = yield* passTime(settled(assemblies, thread));
      assert.deepEqual(status.shapes, ["ready", "ready", "failed", "ready"]);
      assert.deepEqual(status.stoppedBy, silent);
      assert.isTrue(status.robot?.isWhole);
    }
    onshape.fails = () => null;
    const thread = ThreadId.make("robot 7");
    yield* assemblies.sync({ threadId: thread });
    const after = yield* settled(assemblies, thread);
    assert.deepInclude(after, { shapes: Array(4).fill("ready"), stoppedBy: null });
  }),
);

robotTest("P1.3 stops asking once two parts in a row never came", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const kinds = Array.from({ length: 12 }, (_, at) => `f${at.toString(16)}`.padEnd(24, "0"));
    onshape.assemblies[ROBOT] = kinds.map((tab) => ({ name: tab, tab }));
    const silent = new OnshapeUnavailableError({ maybeSent: true });
    onshape.fails = (path) => (path.startsWith("/partstudios") ? silent : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const { shapes, stoppedBy } = yield* passTime(settled(assemblies));
    assert.deepEqual(stoppedBy, silent);
    assert.lengthOf(
      shapes.filter((state) => state === "failed"),
      1,
    );
    assert.lengthOf(
      shapes.filter((state) => state === "waiting"),
      11,
    );
    assert.isAtMost(shapeReads().length, 12);
  }),
);

const revisionOf = (assemblies: CadAssemblies.CadAssemblies["Service"]) =>
  Effect.map(statusOf(assemblies), (status) => status!.revision);

robotTest(
  "P1.4 a cancelled first opening leaves nothing open, and nothing to read twice",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      yield* assemblies.cancel({ threadId, revision: 1 });
      const held = yield* hold(onshape, `/e/${MOTOR}/gltf`);
      const told: Array<boolean | null> = [];
      yield* assemblies.status({ threadId }).pipe(
        Stream.runForEach((status) => Effect.sync(() => told.push(status && status.isLoading))),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* held.reached;
      yield* assemblies.status({ threadId }).pipe(
        Stream.filter((status) => status?.shapes.join() === "waiting,ready,ready"),
        Stream.runHead,
      );
      yield* assemblies.cancel({ threadId, revision: yield* revisionOf(assemblies) });
      yield* held.release;
      assert.isNull(yield* statusOf(assemblies));
      yield* TestClock.withLive(Effect.sleep("50 millis"));
      // Never one that is not read any more and still there.
      assert.isNull(told.at(-1));
      assert.notInclude(told, false);
      assert.strictEqual(yield* reasonOf(assemblies.sync({ threadId })), "no-assembly");
      assert.isNull(yield* statusOf(yield* world.start));
      onshape.before = () => Effect.void;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const whole = yield* settled(assemblies);
      assert.deepEqual(whole.shapes, ["ready", "ready", "ready"]);
      // The motor's first answer never came.
      assert.lengthOf(shapeReads(), 4);
      // Whoever is late with it takes nothing away.
      yield* assemblies.cancel({ threadId, revision: whole.revision });
      assert.deepEqual(yield* statusOf(assemblies), whole);
    }),
);

robotTest("P1.5 cancelling one that was replaced meanwhile leaves the next one alone", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const other = id("8");
    onshape.assemblies[SECOND] = [{ name: "Only", tab: other }];
    const held = yield* hold(onshape, `/e/${MOTOR}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    const first = yield* revisionOf(assemblies);
    // The very same one, opened once more.
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* assemblies.cancel({ threadId, revision: first });
    const before = yield* revisionOf(assemblies);
    assert.isAbove(before, first);
    const next = yield* hold(onshape, `/e/${other}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(SECOND) });
    yield* next.reached;
    yield* assemblies.cancel({ threadId, revision: before });
    yield* next.release;
    assert.deepInclude(yield* settled(assemblies), { name: "Robot b", shapes: ["ready"] });
    // Nor does it end a sync of a robot that is on screen.
    onshape.lengths[other] = 0.7;
    onshape.now = id("7");
    const again = yield* hold(onshape, `/e/${other}/gltf`);
    yield* assemblies.sync({ threadId });
    yield* again.reached;
    yield* assemblies.cancel({ threadId, revision: yield* revisionOf(assemblies) });
    yield* again.release;
    const synced = yield* settled(assemblies);
    assert.strictEqual(synced.robot?.revision, synced.revision);
  }),
);

robotTest("P1.6 the first picture has what was placed while it was made", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    const extra = yield* extraOf(world, ["new-1"]);
    const seen = new Set<string>();
    yield* assemblies.status({ threadId }).pipe(
      Stream.runForEach((status) =>
        Effect.sync(() => status?.robot && seen.add(status.robot.modelId)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* drawingBegins(world);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-1"]);
    assert.strictEqual(seen.size, 1);
  }),
);

robotTest("P1.7 what is on screen stays when a lost shape never comes again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const { sources } = (yield* assemblies.read({ threadId })).assembly;
    yield* loseShape(world, keyOf(sources[1]!));
    const silent = new OnshapeUnavailableError({ maybeSent: true });
    onshape.fails = (path) => (path.includes("/partstudios/") ? silent : null);
    yield* assemblies.sync({ threadId });
    const status = yield* passTime(settled(assemblies));
    assert.deepEqual(status.robot, before.robot);
    assert.deepEqual(status.stoppedBy, silent);
    assert.lengthOf(yield* world.drawn, 4);

    // The same for one that never was whole.
    const other = ThreadId.make("other");
    onshape.now = id("7");
    onshape.lengths = { [PLATE]: 0.4, [ARM]: 0.5 };
    onshape.fails = (path) =>
      path.includes(`/e/${ARM}/gltf`) ? new OnshapeBlockedError({ reason: "limited" }) : null;
    // The other one is here by then.
    onshape.before = (path) =>
      path.includes(`/e/${ARM}/gltf`) ? Effect.sleep("30 seconds") : Effect.void;
    yield* assemblies.open({ threadId: other, url: linkTo(ROBOT) });
    const partial = yield* passTime(settled(assemblies, other));
    assert.deepEqual(partial.shapes, ["ready", "ready", "waiting"]);
    assert.isFalse(partial.robot?.isWhole);
    // What is placed on it comes and goes all the same.
    const placing = { threadId: other, on: onTab(ROBOT) };
    yield* assemblies.drawWith({ ...placing, extra: yield* extraOf(world, ["new-1"]) });
    assert.deepEqual(placedIn(yield* settled(assemblies, other)), ["new-1"]);
    yield* assemblies.drawWith({ ...placing, extra: NOTHING });
    assert.deepEqual((yield* settled(assemblies, other)).robot, partial.robot);
    const { assembly } = yield* assemblies.read({ threadId: other });
    yield* loseShape(world, keyOf(assembly.sources[1]!));
    onshape.fails = (path) => (path.includes("/partstudios/") ? silent : null);
    yield* assemblies.sync({ threadId: other });
    assert.deepEqual((yield* passTime(settled(assemblies, other))).robot, partial.robot);
  }),
);

robotTest("P1.9 reads a shape again when nobody says whether its tab still has it", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    onshape.now = id("7");
    onshape.tabVersions[MORE] = "c1".repeat(12);
    onshape.before = (path) => (path.endsWith("/features") ? Effect.never : Effect.void);
    onshape.calls.length = 0;
    yield* assemblies.sync({ threadId });
    const { shapes, stoppedBy } = yield* passTime(settled(assemblies));
    assert.deepEqual({ shapes, stoppedBy }, { shapes: Array(3).fill("ready"), stoppedBy: null });
    // Of the plate and of the arm.
    assert.lengthOf(
      onshape.calls.filter(({ path }) => path.endsWith("/features")),
      2,
    );
    assert.lengthOf(world.shapeReads(), 2);
  }),
);

robotTest("R2.10 a link that leads elsewhere is refused, and the open assembly stays", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const { length } = onshape.calls;
    const elsewhere = `https://example.com/documents/${DOCUMENT}`;
    assert.strictEqual(
      yield* reasonOf(assemblies.open({ threadId, url: elsewhere })),
      "not-an-assembly",
    );
    assert.lengthOf(onshape.calls, length);
    onshape.status = (path) => (path.startsWith("/assemblies") ? 404 : 200);
    assert.strictEqual(
      yield* reasonOf(assemblies.open({ threadId, url: linkTo(PLATE) })),
      "not-an-assembly",
    );
    assert.deepEqual(yield* statusOf(assemblies), before);
  }),
);

robotTest("R4.8 says that the shapes could not be put together, and keeps the list", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    // The disk damages every shape, and one more piece has to be drawn.
    const names = yield* world.fs.readDirectory(world.fileOf("").replace(/\/[^/]*$/, ""));
    for (const name of names)
      if (name.endsWith(".cadm") && !name.startsWith(before.robot!.modelId))
        yield* world.fs.writeFileString(world.fileOf(name.slice(0, -5)), "damaged");
    onshape.assemblies[ROBOT] = [...robot, { name: "More", tab: PLATE }];
    yield* assemblies.sync({ threadId });
    const status = yield* settled(assemblies);
    assert.isTrue(status.isDrawingBroken);
    assert.deepEqual(status.robot, before.robot);
    assert.lengthOf((yield* assemblies.read({ threadId })).assembly.pieces, 5);
    const restarted = yield* settled(yield* world.start);
    assert.isTrue(restarted.isDrawingBroken);
    assert.notInclude(restarted.shapes, "waiting");
  }),
);

robotTest(
  "R4.9 a limit that only the parts lists meet ends the load, and keeps no gray shapes",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      const limited = new OnshapeBlockedError({ reason: "limited" });
      onshape.fails = (path) => (path.startsWith("/parts/") ? limited : null);
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const status = yield* settled(assemblies);
      assert.deepInclude(status, { shapes: ["waiting", "waiting", "waiting"], stoppedBy: limited });
      const { length } = shapeReads();
      onshape.fails = () => null;
      yield* assemblies.sync({ threadId });
      assert.deepInclude(yield* settled(assemblies), {
        shapes: ["ready", "ready", "ready"],
        stoppedBy: null,
      });
      assert.lengthOf(shapeReads(), length + 3);
    }),
);

/** Ends once a robot is being put together. */
const drawingBegins = ({ fs, fileOf }: World) =>
  fs.readDirectory(fileOf("").replace(/\/[^/]*$/, ""), { recursive: true }).pipe(
    Effect.map((names) => names.some((name) => name.endsWith("robot.json"))),
    // Not even the folder is there at first.
    Effect.orElseSucceed(() => false),
    Effect.repeat({ until: (isIt) => isIt, schedule: Schedule.spaced("5 millis") }),
    TestClock.withLive,
  );

robotTest("R4.11 a read goes on for the others when the one who began it goes elsewhere", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const other = ThreadId.make("other");
    onshape.assemblies[ROBOT] = [{ name: "Left", tab: PLATE }];
    onshape.assemblies[SECOND] = [{ name: "Only", tab: ARM }];
    const held = yield* hold(onshape, `/e/${PLATE}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    yield* assemblies.open({ threadId: other, url: linkTo(ROBOT) });
    // Nothing shows that the other one waits by now.
    yield* TestClock.withLive(Effect.sleep("200 millis"));
    yield* assemblies.open({ threadId, url: linkTo(SECOND) });
    yield* held.release;
    assert.deepEqual((yield* settled(assemblies, other)).shapes, ["ready"]);
    assert.deepEqual((yield* settled(assemblies)).shapes, ["ready"]);
    assert.lengthOf(
      shapeReads().filter(({ path }) => path.includes(PLATE)),
      1,
    );
  }),
);

/** The one file about the thread's assembly. */
const threadFile = Effect.fnUntraced(function* ({ fs, fileOf }: World) {
  const folder = fileOf("").replace(/cad-models.*$/, "cad-assemblies/threads");
  const [name] = yield* fs.readDirectory(folder);
  return `${folder}/${name}`;
});

robotTest("R4.12 the old assembly stays as it was when the disk refuses the next one", (world) =>
  Effect.gen(function* () {
    const { fs, onshape } = world;
    const assemblies = yield* world.start;
    onshape.assemblies[SECOND] = [{ name: "Only", tab: ARM }];
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const file = yield* threadFile(world);
    yield* fs.remove(file);
    yield* fs.makeDirectory(`${file}/in the way`, { recursive: true });
    assert.strictEqual(
      yield* reasonOf(assemblies.open({ threadId, url: linkTo(SECOND) })),
      "storage-failed",
    );
    assert.deepEqual(yield* statusOf(assemblies), before);
    const { modelId } = yield* assemblies.readModel({ threadId });
    assert.strictEqual(modelId, before.robot?.modelId);
  }),
);

robotTest("R4.13 a robot that nobody noted is not given out as another one", (world) =>
  Effect.gen(function* () {
    const { fs, onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const file = yield* threadFile(world);
    const older = yield* fs.readFileString(file);
    onshape.now = id("7");
    onshape.lengths[PLATE] = 0.5;
    yield* assemblies.sync({ threadId });
    const newest = yield* settled(assemblies);
    // The server ended after the last robot was put together, and before it was noted.
    yield* fs.writeFileString(file, older);
    const restarted = yield* world.start;
    assert.isNull((yield* statusOf(restarted))!.robot);
    assert.strictEqual(yield* reasonOf(restarted.readModel({ threadId })), "no-model");
    yield* restarted.sync({ threadId });
    assert.strictEqual((yield* settled(restarted)).robot?.modelId, newest.robot?.modelId);
  }),
);

robotTest("R4.14 a file that nobody can read counts as no assembly", (world) =>
  Effect.gen(function* () {
    const { fs } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const file = yield* threadFile(world);
    const text = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, text.replace('"formatVersion":1', '"formatVersion":2'));
    const restarted = yield* world.start;
    assert.isNull(yield* statusOf(restarted));
    assert.strictEqual(yield* reasonOf(restarted.sync({ threadId })), "no-assembly");
    yield* restarted.open({ threadId, url: linkTo(ROBOT) });
    assert.lengthOf((yield* settled(restarted)).shapes, 3);
  }),
);

/** Loses the file of a shape that is kept for `tab`. */
const loseShape = Effect.fnUntraced(function* ({ fs, fileOf, digest }: World, tab: string) {
  const folder = fileOf("").replace(/cad-models.*$/, "cad-assemblies/shapes");
  const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(tab));
  const file = `${folder}/${hash}.json`;
  const { modelId } = JSON.parse(yield* fs.readFileString(file));
  yield* fs.remove(fileOf(modelId));
  return modelId as string;
});

robotTest("R4.15 a shape whose file is gone is read again with a sync", (world) =>
  Effect.gen(function* () {
    const { fs, shapes, fileOf, shapeReads } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const { sources } = (yield* assemblies.read({ threadId })).assembly;
    const modelId = yield* loseShape(world, keyOf(sources[0]!));
    assert.isFalse(yield* shapes.keepShape({ threadId, modelId }));
    yield* assemblies.sync({ threadId });
    const after = yield* settled(assemblies);
    assert.deepInclude(after, { shapes: ["ready", "ready", "ready"], isDrawingBroken: false });
    assert.lengthOf(shapeReads(), 4);
    assert.isTrue(yield* fs.exists(fileOf(modelId)));
  }),
);

robotTest(
  "L17 a shape that the user loaded stays with the chat through syncs and other robots",
  (world) =>
    Effect.gen(function* () {
      const { fs, fileOf, onshape } = world;
      onshape.assemblies[SECOND] = [{ name: "Only", tab: ARM }];
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const { sources } = (yield* assemblies.read({ threadId })).assembly;
      const source = {
        ...sources[0]!,
        elementId: OnshapeElementId.make(id("8")),
        versionId: OnshapeVersionId.make(id("5")),
      };
      const accountId = OnshapeUserId.make(id("c"));
      const load = (partId: string) =>
        assemblies.loadShape({ threadId, accountId, source, partId });
      assert.isTrue(yield* load("PART"));
      // Onshape can list a part, and draw only the others of its tab. Those have to stay.
      assert.isFalse(yield* load("LISTED"));
      const modelId = (yield* assemblies.shapeOf({ threadId, source }))!;
      yield* settled(assemblies);
      yield* assemblies.sync({ threadId });
      yield* settled(assemblies);
      yield* assemblies.open({ threadId, url: linkTo(SECOND) });
      yield* settled(assemblies);
      // What the clean-up goes by.
      const folder = fileOf("").replace(/cad-models.*$/, "cad-models");
      const names = yield* fs.readDirectory(folder, { recursive: true });
      const records = yield* Effect.forEach(
        names.filter((name) => name.endsWith(".json")),
        (name) => fs.readFileString(`${folder}/${name}`),
      );
      assert.deepEqual(
        records.flatMap((text) => JSON.parse(text).pinned ?? []),
        [modelId],
      );
      assert.strictEqual(yield* assemblies.shapeOf({ threadId, source }), modelId);
    }),
);

/** Holds all builds of an assembly with twelve kinds of parts, until it is let go. */
const holdBuilds = Effect.fnUntraced(function* ({ onshape }: World) {
  const kinds = Array.from({ length: 12 }, (_, at) => `f${at.toString(16)}`.padEnd(24, "0"));
  onshape.assemblies[ROBOT] = kinds.map((tab) => ({ name: tab, tab }));
  const released = yield* Deferred.make<void>();
  buildGate = Deferred.await(released);
  held = 0;
  const release = Effect.suspend(() => {
    buildGate = Effect.void;
    return Deferred.succeed(released, undefined);
  });
  yield* Effect.addFinalizer(() => release);
  const until = (count: number) =>
    Effect.sync(() => held >= count).pipe(
      Effect.repeat({ until: (areThere) => areThere, schedule: Schedule.spaced("5 millis") }),
      TestClock.withLive,
    );
  return { release, until };
});

// Ways this can go wrong: a shape that is being built keeps the next from being asked for; so many answers
// are asked for ahead that they fill the memory; those in hand are thrown away or not shown when the reading
// stops; a cancel waits for all of them; or an answer does not count as one before it is built.
robotTest("P1.10 asks for the next shapes while others are built, and keeps what came", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const builds = yield* holdBuilds(world);
    const limited = new OnshapeBlockedError({ reason: "limited" });
    // Whatever comes after the eight that can be in hand.
    onshape.fails = (path) => (path.endsWith("/gltf") && shapeReads().length > 8 ? limited : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* builds.until(8);
    assert.lengthOf(shapeReads(), 8);
    yield* builds.release;
    const stopped = yield* settled(assemblies);
    assert.deepEqual(stopped.stoppedBy, limited);
    assert.lengthOf(
      stopped.shapes.filter((state) => state === "ready"),
      8,
    );
    assert.lengthOf(
      stopped.shapes.filter((state) => state === "waiting"),
      4,
    );
    assert.lengthOf(yield* world.drawn, 8);
    onshape.fails = () => null;
    onshape.calls.length = 0;
    yield* assemblies.sync({ threadId });
    assert.deepEqual((yield* settled(assemblies)).shapes, Array(12).fill("ready"));
    assert.lengthOf(shapeReads(), 4);
  }),
);

robotTest("P1.11 a cancel does not wait for what is still to be built", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    const builds = yield* holdBuilds(world);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* builds.until(8);
    yield* assemblies.cancel({ threadId, revision: yield* revisionOf(assemblies) });
    assert.isNull(yield* statusOf(assemblies));
    assert.isNull(yield* statusOf(yield* world.start));
  }),
);

robotTest("P1.12 an answer counts as one before its shape is built", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const builds = yield* holdBuilds(world);
    const silent = new OnshapeUnavailableError({ maybeSent: true });
    const second = yield* Deferred.make<void>();
    // One never comes, then two answer, and then another one never comes.
    onshape.before = (path) =>
      path.endsWith("/e/f50000000000000000000000/gltf") ? Deferred.await(second) : Effect.void;
    onshape.fails = (path) => (/\/e\/f[05]0+\/gltf$/.test(path) ? silent : null);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes[0] === "failed"),
      Stream.runHead,
      passTime,
    );
    yield* builds.until(6);
    yield* Deferred.succeed(second, undefined);
    yield* passTime(
      assemblies.status({ threadId }).pipe(
        Stream.filter((status) => status?.shapes[5] === "failed"),
        Stream.runHead,
      ),
    );
    yield* builds.release;
    const { shapes } = yield* settled(assemblies);
    assert.lengthOf(
      shapes.filter((state) => state === "failed"),
      2,
    );
    assert.lengthOf(
      shapes.filter((state) => state === "ready"),
      10,
    );
  }),
);

robotTest("P1.13 a refusal between two that never come is an answer too", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const kinds = ["1", "2", "3", "4"].map((digit) => `f${digit}`.padEnd(24, "0"));
    onshape.assemblies[ROBOT] = kinds.map((tab) => ({ name: tab, tab }));
    const gates = yield* Effect.forEach(kinds, () => Deferred.make<void>());
    const at = (path: string) => kinds.findIndex((tab) => path.endsWith(`/e/${tab}/gltf`));
    onshape.before = (path) => (gates[at(path)] ? Deferred.await(gates[at(path)]!) : Effect.void);
    onshape.fails = (path) =>
      [0, 2].includes(at(path)) ? new OnshapeUnavailableError({ maybeSent: true }) : null;
    onshape.status = (path) => (at(path) === 1 ? 403 : 200);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    for (const [index, gate] of gates.entries()) {
      yield* Deferred.succeed(gate, undefined);
      yield* passTime(
        assemblies.status({ threadId }).pipe(
          Stream.filter((status) => status?.shapes[index] !== "waiting"),
          Stream.runHead,
        ),
      );
    }
    assert.deepEqual((yield* settled(assemblies)).shapes, ["failed", "failed", "failed", "ready"]);
  }),
);

const untilReads = (shapeReads: World["shapeReads"], count: number) =>
  Effect.sync(() => shapeReads().length >= count).pipe(
    Effect.repeat({ until: (areThere) => areThere, schedule: Schedule.spaced("5 millis") }),
    TestClock.withLive,
  );

robotTest("R4.16 a shape that somebody else got meanwhile is not read again", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    const other = ThreadId.make("other");
    const last = id("8");
    onshape.assemblies[SECOND] = [{ name: "Only", tab: last }];
    const released = yield* Deferred.make<void>();
    const isHeld = (path: string) => path.endsWith("/gltf") && !path.includes(last);
    onshape.before = (path) => (isHeld(path) ? Deferred.await(released) : Effect.void);
    // Four at a time, so its turn comes only after the others.
    onshape.assemblies[ROBOT] = [PLATE, ARM, MOTOR, id("9"), last].map((tab) => ({
      name: tab,
      tab,
    }));
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* untilReads(shapeReads, 4);
    yield* assemblies.open({ threadId: other, url: linkTo(SECOND) });
    yield* settled(assemblies, other);
    yield* Deferred.succeed(released, undefined);
    assert.deepEqual((yield* settled(assemblies)).shapes, Array(5).fill("ready"));
    assert.lengthOf(shapeReads(), 5);
  }),
);

// Ways this can go wrong: the tab that takes longest begins when the others are done, or many copies of one
// part are taken for many parts; more are read at once than intended; or something is asked for twice.
robotTest(
  "P1.8 begins with the tabs that the assembly uses the most parts of, four at once",
  (world) =>
    Effect.gen(function* () {
      const { onshape, shapeReads } = world;
      const assemblies = yield* world.start;
      const kinds = Array.from({ length: 6 }, (_, at) => `f${at}`.padEnd(24, "0"));
      onshape.assemblies[ROBOT] = [
        ...kinds.map((tab) => ({ name: tab, tab })),
        ...Array.from({ length: 20 }, (_, at) => ({ name: `Copy ${at}`, tab: kinds[3]! })),
        ...["A", "B"].map((partId) => ({ name: partId, tab: kinds[4]!, partId })),
        ...["A", "B", "C"].map((partId) => ({ name: `Last ${partId}`, tab: kinds[5]!, partId })),
      ];
      const released = yield* Deferred.make<void>();
      onshape.before = (path) => (path.endsWith("/gltf") ? Deferred.await(released) : Effect.void);
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* untilReads(shapeReads, 4);
      // And a while for one too many.
      yield* TestClock.withLive(Effect.sleep("100 millis"));
      const begun = shapeReads().map(({ path }) => /\/e\/(\w+)/.exec(path)![1]);
      // Which of the four asks first depends on the disk.
      assert.sameMembers(begun, [kinds[5]!, kinds[4]!, kinds[0]!, kinds[1]!]);
      yield* Deferred.succeed(released, undefined);
      assert.deepEqual((yield* settled(assemblies)).shapes, Array(6).fill("ready"));
      const asked = onshape.calls.map(({ path, query }) => `${path} ${JSON.stringify(query)}`);
      assert.lengthOf(new Set(asked), asked.length);
    }),
);

robotTest("R4.17 a whole robot stays when a lost shape cannot be read again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const { sources } = (yield* assemblies.read({ threadId })).assembly;
    yield* loseShape(world, keyOf(sources[1]!));
    const limited = new OnshapeBlockedError({ reason: "limited" });
    onshape.fails = (path) => (path.includes("/partstudios/") ? limited : null);
    // Again, and once more after a restart: it is not taken for a robot that was still growing.
    for (const service of [assemblies, assemblies, yield* world.start]) {
      yield* service.sync({ threadId });
      const status = yield* settled(service);
      assert.deepInclude(status, { stoppedBy: limited, shapes: ["ready", "waiting", "ready"] });
      assert.deepEqual(status.robot, before.robot);
      assert.lengthOf(yield* world.drawn, 4);
    }
    onshape.fails = () => null;
    yield* assemblies.sync({ threadId });
    assert.deepEqual((yield* settled(assemblies)).robot, before.robot);
  }),
);

robotTest(
  "R4.18 the status and the file are of the same robot, wherever a load is cut off",
  (world) =>
    Effect.gen(function* () {
      const { onshape, holdCleanup } = world;
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* settled(assemblies);
      // The next robot is recorded, and the store is still tidying up after it.
      onshape.now = id("7");
      onshape.lengths[PLATE] = 0.5;
      const before = (yield* assemblies.readModel({ threadId })).modelId;
      yield* assemblies.sync({ threadId });
      yield* drawingBegins(world);
      const held = yield* holdCleanup;
      const recorded = assemblies
        .readModel({ threadId })
        .pipe(Effect.map(({ modelId }) => modelId !== before));
      yield* recorded.pipe(
        Effect.repeat({ until: (isIt) => isIt, schedule: Schedule.spaced("5 millis") }),
        TestClock.withLive,
      );
      const during = (yield* statusOf(assemblies))!;
      assert.strictEqual(
        during.robot?.modelId,
        (yield* assemblies.readModel({ threadId })).modelId,
      );
      onshape.now = id("8");
      onshape.fails = (path) =>
        path.includes("/partstudios/") ? new OnshapeBlockedError({ reason: "limited" }) : null;
      yield* assemblies.sync({ threadId });
      yield* held.release;
      const { robot: shown } = yield* settled(assemblies);
      assert.strictEqual(shown?.modelId, (yield* assemblies.readModel({ threadId })).modelId);
    }),
);

robotTest("R4.19 a robot is whole although its last source has nothing to draw", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const held = yield* hold(onshape, `/e/${MOTOR}/gltf`);
    onshape.status = (path) => (path.includes(`/e/${MOTOR}/gltf`) ? 400 : 200);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    // Everything else is here already.
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.shapes.join() === "waiting,ready,ready"),
      Stream.runHead,
    );
    yield* held.release;
    const before = yield* settled(assemblies);
    assert.deepEqual(before.shapes, ["empty", "ready", "ready"]);
    assert.isTrue(before.robot?.isWhole);

    const { sources } = (yield* assemblies.read({ threadId })).assembly;
    yield* loseShape(world, keyOf(sources[1]!));
    const limited = new OnshapeBlockedError({ reason: "limited" });
    onshape.fails = (path) => (path.includes("/partstudios/") ? limited : null);
    yield* assemblies.sync({ threadId });
    assert.deepEqual((yield* settled(assemblies)).robot, before.robot);
    assert.lengthOf(yield* world.drawn, 3);
  }),
);

/** A piece that is not of the assembly, with a shape that is stored here. */
const extraOf = Effect.fnUntraced(function* (
  world: World,
  names: ReadonlyArray<string>,
  length = 0.3,
  x = 0.5,
) {
  const { faces, edges } = syntheticTessellation([
    { id: "NEW", size: [length, 0.02, 0.02], holes: 0, segments: 8, position: [0.1, 0, 0] },
  ]);
  const shape = yield* world.shapes.saveShape({
    threadId,
    facesGlb: syntheticGlb(faces),
    edgesJson: new TextEncoder().encode(JSON.stringify(edges)),
    partColors: new Map(),
    solidParts: new Map(),
  });
  const pieces = names.map((name) => ({
    path: [name],
    name,
    kind: "part" as const,
    state: "shown" as const,
    isHidden: false,
    transform: UNMOVED.with(12, x),
    shape: { source: 0, partId: "NEW" },
  }));
  return { pieces, shapes: [shape!] };
});
const onTab = (tab: string) => ({
  documentId: OnshapeDocumentId.make(DOCUMENT),
  workspaceId: OnshapeWorkspaceId.make(WORKSPACE),
  elementId: OnshapeElementId.make(tab),
});
const NOTHING = { pieces: [], shapes: [] };
const placedIn = ({ robot }: { readonly robot: CadAssemblyStatus["robot"] }) =>
  robot?.placed.map(({ placedId }) => placedId);

robotTest(
  "a checked merge keeps its solved robot through restart until a real Main change",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      onshape.mates = [
        {
          id: "M",
          featureType: "mate",
          suppressed: false,
          featureData: {
            name: "Fastened 1",
            mateType: "FASTENED",
            matedEntities: ["Left", "Right"].map((path) => ({ matedOccurrence: [path] })),
          },
        },
      ];
      onshape.withSizes = true;
      onshape.assemblies[ROBOT] = robot.map((p) => (p.tab === PLATE ? { ...p, partId: "NEW" } : p));
      onshape.partIds[PLATE] = "NEW";
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const before = yield* settled(assemblies);
      const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
      const preview = OnshapeMicroversionId.make(id("6"));
      onshape.mateStates["M"] = { featureStatus: "ERROR", inactive: true };
      onshape.now = preview;
      onshape.places.set("Arm", UNMOVED.with(11, 0.42));
      const modelId = (yield* extraOf(world, [], 0.55)).shapes[0]!;
      const draftRevision = 4;
      const drawn = yield* assemblies.drawDraft({
        threadId,
        baseModelId: before.robot!.modelId,
        tab: base,
        draftRevision,
        modelId,
        partIds: new Map([["NEW", "NEW"]]),
        exact: true,
        preview,
      });
      assert.isNotNull(drawn);
      const calls = onshape.calls.length;
      const source = { ...base, microversionId: OnshapeMicroversionId.make(id("7")) };
      onshape.now = source.microversionId;
      const variableStudios = [
        { elementId: OnshapeElementId.make(MORE), name: "Sizes", variables: [] },
      ];
      const checked = {
        base,
        microversionId: preview,
        modelId,
        draftRevision,
        variableStudios,
        unaffected: [OnshapeElementId.make(ARM)],
      };
      yield* assemblies.sync({ threadId, seen: before.revision, merged: { source, checked } });
      const after = yield* settled(assemblies);
      assert.deepEqual((yield* assemblies.read({ threadId, waitForSizes: true })).mergedFrom, {
        revision: before.revision,
        draftRevision,
        base,
      });
      assert.deepEqual(onshape.calls.slice(calls), []);
      assert.strictEqual(after.ref.microversionId, source.microversionId);
      assert.isTrue(after.robot?.isWhole);
      const restarted = yield* world.start;
      const { assembly, studios } = yield* restarted.read({ threadId });
      assert.isUndefined((yield* restarted.read({ threadId, waitForSizes: true })).mergedFrom);
      assert.strictEqual(assembly.mates?.features[0]?.state, "broken");
      assert.isTrue(assembly.mates?.features[0]?.isOff);
      assert.deepEqual(studios, variableStudios);
      assert.strictEqual(assembly.sources[0]!.microversionId, id("2"));
      assert.strictEqual(assembly.sources[1]!.microversionId, source.microversionId);
      assert.strictEqual(
        yield* restarted.shapeOf({ threadId, source: assembly.sources[1]! }),
        modelId,
      );
      const merged = headerIn(yield* world.fs.readFile(world.fileOf(after.robot!.modelId)));
      assert.closeTo(merged.parts.find((p) => p.partId === "Arm")!.transform[14]!, 0.42, 1e-6);
      assert.deepEqual((yield* settled(restarted)).robot, after.robot);

      onshape.now = id("8");
      onshape.places.clear();
      onshape.lengths[PLATE] = 0.8;
      yield* restarted.sync({ threadId });
      const edited = yield* settled(restarted);
      assert.strictEqual(edited.ref.microversionId, onshape.now);
      assert.notStrictEqual(edited.robot?.modelId, after.robot?.modelId);
      assert.notStrictEqual(
        yield* restarted.shapeOf({ threadId, source: assembly.sources[1]! }),
        modelId,
      );
      assert.isTrue(
        onshape.calls.slice(calls).some(({ path }) => path.includes(`/e/${PLATE}/gltf`)),
      );
    }),
);

robotTest("restart adoption keeps a later Main and a different account out of this chat", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
    const resume = { accountId, base, microversionId: OnshapeMicroversionId.make(id("7")) };
    onshape.now = OnshapeMicroversionId.make(id("8"));
    yield* assemblies.sync({ threadId, resume });
    assert.deepEqual((yield* settled(assemblies)).ref, before.ref);
    onshape.now = resume.microversionId;
    onshape.signedIn = OnshapeUserId.make(id("5"));
    yield* assemblies.sync({ threadId, resume });
    assert.deepEqual((yield* settled(assemblies)).ref, before.ref);
    onshape.signedIn = accountId;
    yield* assemblies.sync({ threadId, resume });
    assert.strictEqual((yield* settled(assemblies)).ref.microversionId, resume.microversionId);
    const count = onshape.calls.length;
    yield* assemblies.sync({ threadId, resume });
    assert.lengthOf(onshape.calls, count);
  }),
);

robotTest("a busy sync and the first placement must not stall a Send receipt", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const tab = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
    const localModelId = (yield* extraOf(world, [], 0.55)).shapes[0]!;
    const draft = yield* assemblies.drawDraft({
      threadId,
      tab,
      baseModelId: before.robot!.modelId,
      draftRevision: 4,
      modelId: localModelId,
      partIds: new Map([["PART", "NEW"]]),
    });
    assert.isNotNull(draft);
    const extra = yield* extraOf(world, ["Added"]);
    const gate = yield* world.holdSave;
    const sync = yield* Effect.forkChild(assemblies.sync({ threadId }));
    yield* gate.reached;
    const placing = yield* Effect.forkChild(
      assemblies.drawWith({ threadId, on: onTab(ROBOT), extra }),
      { startImmediately: true },
    );
    yield* assemblies
      .keepSentDrawing({
        threadId,
        tab,
        localModelId,
        draftRevision: 4,
        preview: OnshapeMicroversionId.make(id("6")),
      })
      .pipe(Effect.timeout("1 second"), TestClock.withLive, Effect.ensuring(gate.release));
    yield* Fiber.join(sync);
    yield* Fiber.join(placing);
    const after = yield* settled(assemblies);
    assert.lengthOf(after.robot!.placed, 1);
    assert.notStrictEqual(after.robot!.modelId, draft!.modelId);
  }),
);

// An in-flight drawing holds the thread lock even after its file is visible.
robotTest("a busy drawing must not stall a Send receipt", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const extra = yield* extraOf(world, ["Added"]);
    const gate = yield* world.holdCleanup;
    const drawing = yield* Effect.forkChild(
      assemblies.drawWith({ threadId, on: onTab(ROBOT), extra }),
    );
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((s) => s?.robot?.placed.length === 1),
      Stream.runHead,
    );
    yield* assemblies
      .keepSentDrawing({
        threadId,
        tab: { ...before.ref, elementId: OnshapeElementId.make(PLATE) },
        localModelId: extra.shapes[0]!,
        preview: OnshapeMicroversionId.make(id("6")),
        draftRevision: 4,
      })
      .pipe(Effect.timeout("1 second"), TestClock.withLive, Effect.ensuring(gate.release));
    yield* Fiber.join(drawing);
  }),
);

// Closing on the receipt can predate even the assembly list. An older drawing, another
// tab, a replacement rebuild, or unsent placements must not stand in for the Send.
// The saved picture is for display only and a real read must still replace it.
for (const reason of [
  "receipt",
  "loading",
  "revision",
  "tab",
  "rebuild",
  "placed",
  "exact",
  "other branch",
  "other checked file",
] as const) {
  robotTest(`restart with a sent local picture: ${reason}`, (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const exact =
        reason === "exact" || reason === "other branch" || reason === "other checked file";
      const preview = OnshapeMicroversionId.make(id("6"));
      const merged = OnshapeMicroversionId.make(id("7"));
      const { base, before, drawn } = yield* Effect.scoped(
        Effect.gen(function* () {
          const assemblies = yield* world.start;
          yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
          yield* settled(assemblies);
          if (reason === "placed")
            yield* assemblies.drawWith({
              threadId,
              on: onTab(ROBOT),
              extra: yield* extraOf(world, ["Added"]),
            });
          const before = yield* settled(assemblies);
          const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
          const modelId = (yield* extraOf(world, [], 0.55)).shapes[0]!;
          if (exact) onshape.now = preview;
          const drawn = yield* assemblies.drawDraft({
            threadId,
            baseModelId: before.robot!.modelId,
            tab: base,
            draftRevision: 4,
            ...(exact && { exact: true, preview }),
            modelId,
            partIds: new Map([["PART", "NEW"]]),
          });
          assert.isNotNull(drawn);
          onshape.now = merged;
          onshape.lengths[PLATE] = 0.68;
          yield* assemblies.keepSentDrawing({
            threadId,
            tab: reason === "tab" ? { ...base, elementId: OnshapeElementId.make(ARM) } : base,
            draftRevision: reason === "revision" ? 5 : 4,
            preview: reason === "other branch" ? OnshapeMicroversionId.make(id("8")) : preview,
            localModelId: exact ? null : reason === "rebuild" ? "another" : modelId,
            ...(reason === "other checked file" && { checkedModelId: "different" }),
          });
          if (reason === "loading") {
            const pause = yield* hold(onshape, `/e/${PLATE}/gltf`);
            yield* assemblies.sync({ threadId });
            yield* pause.reached;
          }
          return { base, before, drawn };
        }),
      );
      const restarted = yield* world.start;
      const during = yield* settled(restarted);
      const keep = reason === "receipt" || reason === "loading" || reason === "exact";
      assert.strictEqual(
        (yield* restarted.readModel({ threadId })).modelId,
        keep ? drawn!.modelId : before.robot!.modelId,
      );
      assert.strictEqual(!!during.robot?.isUnconfirmed, keep);
      assert.strictEqual(during.robot?.isWhole, !keep);
      if (!keep) return;
      yield* restarted.sync({ threadId, resume: { base, accountId, microversionId: merged } });
      const after = yield* settled(restarted);
      assert.strictEqual(after.ref.microversionId, merged);
      assert.isTrue(after.robot?.isWhole);
      assert.isUndefined(after.robot?.isUnconfirmed);
      assert.notStrictEqual(after.robot?.modelId, drawn!.modelId);
      assert.notStrictEqual(after.robot?.modelId, before.robot!.modelId);
    }),
  );
}

for (const reason of ["quit", "different draft", "limited"]) {
  robotTest(
    `a restart during a merge refresh keeps only a matching checked picture (${reason})`,
    (world) =>
      Effect.gen(function* () {
        const same = reason !== "different draft";
        const { onshape } = world;
        onshape.assemblies[ROBOT] = robot.map((p) =>
          p.tab === PLATE ? { ...p, partId: "NEW" } : p,
        );
        onshape.partIds[PLATE] = "NEW";
        const { before, drawing, source } = yield* Effect.scoped(
          Effect.gen(function* () {
            const assemblies = yield* world.start;
            yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
            const before = yield* settled(assemblies);
            const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
            const preview = OnshapeMicroversionId.make(id("6"));
            onshape.now = preview;
            onshape.places.set("Arm", UNMOVED.with(11, 0.42));
            const modelId = (yield* extraOf(world, [], 0.55)).shapes[0]!;
            const drawing = yield* assemblies.drawDraft({
              threadId,
              baseModelId: before.robot!.modelId,
              tab: base,
              draftRevision: 4,
              modelId,
              partIds: new Map([["NEW", "NEW"]]),
              exact: true,
              preview,
            });
            assert.isNotNull(drawing);
            const source = { ...base, microversionId: OnshapeMicroversionId.make(id("7")) };
            onshape.now = source.microversionId;
            const checked = {
              base,
              microversionId: preview,
              draftRevision: same ? 4 : 5,
              modelId,
              unaffected: [],
              variableStudios: [],
            };
            const neighbour = yield* hold(onshape, `/e/${ARM}/gltf`);
            yield* assemblies.sync({ threadId, merged: { source, checked } });
            yield* neighbour.reached;
            if (reason === "limited") {
              onshape.fails = () => new OnshapeBlockedError({ reason: "limited" });
              yield* neighbour.release;
              const stopped = yield* settled(assemblies);
              assert.isNotNull(stopped.stoppedBy);
              assert.strictEqual(stopped.robot?.modelId, drawing!.modelId);
              assert.isTrue(stopped.robot?.isUnconfirmed);
              onshape.fails = () => null;
            }
            // Closing the service interrupts the read, as on quit.
            return { before, drawing, source };
          }),
        );
        const calls = onshape.calls.length;
        const restarted = yield* world.start;
        const during = yield* settled(restarted);
        assert.strictEqual(during.ref.microversionId, source.microversionId);
        const shown = yield* restarted.readModel({ threadId });
        assert.strictEqual(shown.modelId, same ? drawing!.modelId : before.robot!.modelId);
        assert.strictEqual(during.robot?.modelId, shown.modelId);
        if (same) {
          assert.isTrue(during.robot?.isUnconfirmed);
          assert.isFalse(during.robot?.isWhole);
        }
        assert.strictEqual(onshape.calls.length, calls);
        yield* restarted.sync({
          threadId,
          resume: {
            base: { ...source, microversionId: before.ref.microversionId },
            accountId,
            microversionId: source.microversionId,
          },
        });
        const finished = yield* settled(restarted);
        assert.isTrue(finished.robot?.isWhole);
        assert.isUndefined(finished.robot?.isUnconfirmed);
      }),
  );
}

robotTest(
  "a merge without a preview reads positions and the affected neighbour, keeping the checked tab",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const before = yield* settled(assemblies);
      const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
      const { assembly } = yield* assemblies.read({ threadId });
      const modelId = (yield* assemblies.shapeOf({ threadId, source: assembly.sources[1]! }))!;
      const checked = {
        base,
        microversionId: OnshapeMicroversionId.make(id("6")),
        modelId,
        draftRevision: 4,
        variableStudios: [],
        // The neighbour may derive from the edited tab without reading its variables.
        unaffected: [],
      };
      const source = { ...base, microversionId: OnshapeMicroversionId.make(id("7")) };
      const calls = onshape.calls.length;
      onshape.now = source.microversionId;
      onshape.lengths[ARM] = 0.8;
      onshape.places.set("Arm", UNMOVED.with(11, 0.33));
      yield* assemblies.sync({ threadId, seen: before.revision, merged: { source, checked } });
      const after = yield* settled(assemblies);
      assert.strictEqual(after.ref.microversionId, onshape.now);
      const reads = onshape.calls.slice(calls).map(({ path }) => path);
      assert.isFalse(reads.some((path) => path.includes(`/e/${PLATE}/`)));
      assert.isTrue(reads.some((path) => path.includes(`/e/${ARM}/gltf`)));
      const header = headerIn(yield* world.fs.readFile(world.fileOf(after.robot!.modelId)));
      assert.closeTo(header.parts.find((p) => p.partId === "Arm")!.transform[14]!, 0.33, 1e-6);
    }),
);

robotTest(
  "checks a neighbour while the merged shape is pending and learns its independence once",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      onshape.tabVersions = { [PLATE]: "a1".repeat(12), [ARM]: "b1".repeat(12) };
      onshape.features = { [ARM]: [extrude] };
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const before = yield* settled(assemblies);
      const base = { ...before.ref, elementId: OnshapeElementId.make(PLATE) };
      const { assembly } = yield* assemblies.read({ threadId });
      const modelId = (yield* assemblies.shapeOf({ threadId, source: assembly.sources[1]! }))!;
      const release = yield* Deferred.make<string | null>();
      const checked = {
        base,
        microversionId: OnshapeMicroversionId.make(id("6")),
        pendingModel: Deferred.await(release),
        draftRevision: 4,
        variableStudios: [],
        unaffected: [],
      };
      const source = { ...base, microversionId: OnshapeMicroversionId.make(id("7")) };
      onshape.now = source.microversionId;
      onshape.tabVersions[PLATE] = "a2".repeat(12);
      onshape.calls.length = 0;
      const neighbour = yield* hold(onshape, `/e/${ARM}/features`);
      yield* assemblies.sync({ threadId, merged: { source, checked } });
      yield* neighbour.reached;
      const drawing = assemblies.read({ threadId, forDrawing: true });
      assert.isNull((yield* drawing).readyShapes?.[2]);
      yield* neighbour.release;
      const waiting = yield* assemblies.status({ threadId }).pipe(
        Stream.filter((s) => s?.shapes[2] === "ready"),
        Stream.runHead,
        Effect.map((s) => Option.getOrThrow(s)!),
      );
      assert.strictEqual(waiting.shapes[1], "waiting");
      const partial = yield* drawing;
      assert.isUndefined(partial.original);
      assert.isNull(partial.readyShapes?.[1]);
      assert.isString(partial.readyShapes?.[2]);
      yield* Deferred.succeed(release, modelId);
      assert.isTrue((yield* settled(assemblies)).robot?.isWhole);
      assert.strictEqual((yield* drawing).original?.shapes[2], partial.readyShapes?.[2]);
      assert.isFalse(onshape.calls.some(({ path }) => path.endsWith("/gltf")));

      // A save after the merge cannot take the delayed model. The independent arm still holds.
      onshape.now = id("8");
      onshape.tabVersions[PLATE] = "a3".repeat(12);
      onshape.lengths[PLATE] = 0.7;
      yield* assemblies.sync({ threadId, merged: { source, checked } });
      assert.strictEqual((yield* settled(assemblies)).ref.microversionId, onshape.now);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.endsWith("/features")),
        1,
      );
      assert.isTrue(onshape.calls.some(({ path }) => path.endsWith(`/e/${PLATE}/gltf`)));
    }),
);

// A new shape can move its neighbours by their mates. Never mix the new shape
// with old positions, another branch's answer, or a replacement instance.
robotTest("uses the solved preview positions for the edited studio and its neighbours", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const baseModelId = before.robot!.modelId;
    const { assembly } = yield* assemblies.read({ threadId });
    const preview = OnshapeMicroversionId.make(id("6"));
    const draft = {
      threadId,
      baseModelId,
      tab: { ...assembly.ref, elementId: OnshapeElementId.make(PLATE) },
      draftRevision: 4,
      modelId: (yield* extraOf(world, [], 0.55)).shapes[0]!,
      partIds: new Map([["PART", "NEW"]]),
      exact: true,
      preview,
    };
    // A version other than the one requested must leave the last complete picture up.
    assert.isNull(yield* assemblies.drawDraft(draft));
    onshape.now = preview;
    onshape.places.set("Arm", UNMOVED.with(11, 0.42));
    onshape.places.set("Left", UNMOVED.with(3, 0.17));
    const calls = onshape.calls.length;
    const drawn = (yield* assemblies.drawDraft(draft))!;
    assert.deepEqual(
      onshape.calls.slice(calls).map(({ path }) => path),
      [`/assemblies/d/${DOCUMENT}/m/${preview}/e/${ROBOT}`],
    );
    const header = headerIn(yield* world.fs.readFile(world.fileOf(drawn.modelId)));
    assert.closeTo(header.parts.find((p) => p.partId === "Arm")!.transform[14]!, 0.42, 1e-6);
    // The new mesh has a 0.1 m offset within its Part Studio.
    assert.closeTo(header.parts.find((p) => p.partId === "Left")!.transform[12]!, 0.27, 1e-6);
    assert.deepEqual(
      drawn.moved?.map(({ id }) => id),
      ["Left", "Arm"],
    );
    assert.deepEqual(yield* settled(assemblies), before);
    assert.deepEqual((yield* assemblies.read({ threadId })).assembly, assembly);

    // The local revision can repeat. Only a preview checked against the reopened draft
    // can identify its saved picture, and the solved positions come back with it.
    const restarted = yield* world.start;
    const lookup = { threadId, tab: draft.tab, baseModelId, draftRevision: 4 };
    assert.isNull(yield* restarted.readDraftDrawing(lookup));
    assert.isNull(
      yield* restarted.readDraftDrawing({ ...draft, preview: OnshapeMicroversionId.make(id("5")) }),
    );
    assert.isNull(yield* restarted.readDraftDrawing({ ...draft, baseModelId: "another" }));
    assert.isNull(yield* restarted.readDraftDrawing({ ...draft, draftRevision: 5 }));
    assert.isNull(
      yield* restarted.readDraftDrawing({
        ...draft,
        tab: { ...draft.tab, elementId: OnshapeElementId.make(MOTOR) },
      }),
    );
    assert.deepEqual(yield* restarted.readDraftDrawing(draft), drawn);
    assert.lengthOf(onshape.calls, calls + 1);

    // Placing a part changes the drawing, but not the positions solved for this preview.
    const extra = yield* extraOf(world, ["brace"]);
    const since = onshape.calls.length;
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    const placed = { ...draft, baseModelId: (yield* settled(assemblies)).robot!.modelId };
    const updated = (yield* assemblies.drawDraft(placed))!;
    assert.deepEqual(onshape.calls.slice(since), []);
    const { parts } = headerIn(yield* world.fs.readFile(world.fileOf(updated.modelId)));
    assert.isTrue(parts.some((p) => p.partId === "brace"));
    assert.closeTo(parts.find((p) => p.partId === "Arm")!.transform[14]!, 0.42, 1e-6);

    onshape.assemblies[ROBOT] = robot.filter((p) => p.name !== "Arm");
    onshape.now = id("7");
    assert.isNull(
      yield* assemblies.drawDraft({ ...placed, preview: OnshapeMicroversionId.make(onshape.now) }),
    );
    assert.lengthOf(onshape.calls.slice(since), 1);
  }),
);

// A draft must not become the synced file, change selection ids, drop placed pieces, or replace
// another configuration or a linked version. A late read of the old drawing must fail after sync.
robotTest(
  "draws a draft in every matching occurrence without replacing the saved assembly",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.assemblies[ROBOT] = [
        ...robot,
        { name: "Short", tab: PLATE, configuration: "Length=10" },
        { name: "Linked", tab: PLATE, isLinked: true },
      ];
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* settled(assemblies);
      const extra = yield* extraOf(world, ["Added"]);
      yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
      const before = yield* settled(assemblies);
      const baseModelId = before.robot!.modelId;
      const file = (modelId: string) =>
        world.fs.readFile(world.fileOf(modelId)).pipe(Effect.map(headerIn));
      const original = yield* file(baseModelId);
      const { assembly } = yield* assemblies.read({ threadId });
      const tab = { ...assembly.ref, elementId: OnshapeElementId.make(PLATE) };
      const changed = yield* extraOf(world, [], 0.55);
      const draft = {
        threadId,
        baseModelId,
        tab,
        draftRevision: 4,
        modelId: changed.shapes[0]!,
        partIds: new Map([["PART", "NEW"]]),
      };
      const calls = onshape.calls.length;
      const { modelId: draftModelId, replacements } = (yield* assemblies.drawDraft(draft))!;
      assert.deepEqual(replacements, [
        { id: "Left", partId: "NEW" },
        { id: "Right", partId: "NEW" },
      ]);
      assert.isString(draftModelId);
      assert.notStrictEqual(draftModelId, baseModelId);
      const shown = yield* assemblies.readModel({ threadId, draftModelId });
      assert.strictEqual(shown.modelId, draftModelId);
      const updated = yield* file(shown.modelId);
      assert.deepEqual(
        updated.parts.map((p) => p.partId),
        original.parts.map((p) => p.partId),
      );
      for (const [index, piece] of updated.parts.entries()) {
        const bounds = updated.meshes[piece.mesh]!.bounds;
        if (piece.partId === "Left" || piece.partId === "Right")
          assert.closeTo(bounds.max[0]! - bounds.min[0]!, 0.55, 1e-5);
        else {
          const prior = original.parts[index]!;
          assert.deepEqual(bounds, original.meshes[prior.mesh]!.bounds);
          assert.deepEqual(piece.transform, prior.transform);
        }
      }
      assert.deepEqual(yield* settled(assemblies), before);
      assert.strictEqual((yield* assemblies.readModel({ threadId })).modelId, baseModelId);
      assert.strictEqual(
        (yield* (yield* world.start).readModel({ threadId })).modelId,
        baseModelId,
      );
      assert.isNull(yield* assemblies.drawDraft({ ...draft, partIds: new Map() }));
      // Another solid is present, but it is not the one this occurrence used.
      assert.isNull(
        yield* assemblies.drawDraft({
          ...draft,
          exact: true,
          partIds: new Map([["different", "NEW"]]),
        }),
      );
      assert.isNull(
        yield* assemblies.drawDraft({ ...draft, partIds: new Map([["PART", "gone"]]) }),
      );
      assert.strictEqual(
        (yield* assemblies.readModel({ threadId, draftModelId })).modelId,
        draftModelId,
      );
      assert.isNull(
        yield* assemblies.drawDraft({
          ...draft,
          tab: { ...tab, workspaceId: OnshapeWorkspaceId.make(OTHER) },
        }),
      );
      assert.strictEqual(onshape.calls.length, calls);

      onshape.now = id("7");
      yield* assemblies.sync({ threadId });
      yield* settled(assemblies);
      assert.isNull(yield* assemblies.drawDraft(draft));
      assert.strictEqual(
        yield* reasonOf(assemblies.readModel({ threadId, draftModelId })),
        "no-model",
      );
    }),
);

robotTest(
  "a restart during an unchanged sync never leaves a draft with only the edited part",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const before = yield* settled(assemblies);
      const { assembly } = yield* assemblies.read({ threadId });
      yield* loseShape(world, keyOf(assembly.sources[2]!));
      const held = yield* hold(onshape, `/m/${onshape.now}/e/${ARM}/gltf`);
      yield* assemblies.sync({ threadId });
      yield* held.reached;
      const restarted = yield* world.start;
      const restored = yield* settled(restarted);
      assert.deepEqual(restored.robot, before.robot);
      assert.include(restored.shapes, "waiting");
      const changed = yield* extraOf(world, [], 0.55);
      const drawn = yield* restarted.drawDraft({
        threadId,
        baseModelId: before.robot!.modelId,
        tab: { ...assembly.ref, elementId: OnshapeElementId.make(PLATE) },
        draftRevision: 4,
        modelId: changed.shapes[0]!,
        partIds: new Map([["PART", "NEW"]]),
      });
      yield* held.release;
      yield* settled(assemblies);
      assert.isNull(drawn);
    }),
);

robotTest("D1 D2 D7 draws extra pieces with the robot, until they are taken away", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const plain = yield* settled(assemblies);
    assert.deepEqual(placedIn(plain), []);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: NOTHING });
    assert.deepEqual(yield* settled(assemblies), plain);

    const extra = yield* extraOf(world, ["new-1", "new-2"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    const both = yield* settled(assemblies);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm", "new-1", "new-2"]);
    assert.deepEqual(placedIn(both), ["new-1", "new-2"]);
    assert.deepInclude(both.robot, { revision: plain.revision, isWhole: true, missing: [] });
    // Where it is drawn is its place times how it lies in its own shape, which is not at the middle.
    const { parts } = headerIn(yield* world.fs.readFile(world.fileOf(both.robot!.modelId)));
    const { own } = both.robot!.placed[0]!;
    assert.notDeepEqual(own, UNMOVED);
    const drawnAt = parts.find(({ partId }) => partId === "new-1")!.transform;
    assert.closeTo(drawnAt[12]!, own[12]! + 0.5, 1e-9);

    // Moved only, so whoever shows it moves it there.
    const moved = yield* extraOf(world, ["new-1", "new-2"], 0.3, 0.9);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: moved });
    assert.deepEqual(yield* settled(assemblies), both);
    // Another shape, and one of them less.
    const longer = yield* extraOf(world, ["new-1", "new-2"], 0.4);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: longer });
    assert.notStrictEqual((yield* settled(assemblies)).robot?.modelId, both.robot?.modelId);
    yield* assemblies.drawWith({
      threadId,
      on: onTab(ROBOT),
      extra: yield* extraOf(world, ["new-2"]),
    });
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-2"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: NOTHING });
    assert.deepEqual(yield* settled(assemblies), plain);
    // They are never pieces of the assembly.
    assert.lengthOf((yield* assemblies.read({ threadId })).assembly.pieces, 4);
  }),
);

robotTest("D3 extra pieces stay through a sync, and never bring half a robot", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    yield* assemblies.drawWith({
      threadId,
      on: onTab(ROBOT),
      extra: yield* extraOf(world, ["new-1"]),
    });
    const { robot: before } = yield* settled(assemblies);

    onshape.now = id("2");
    onshape.lengths[ARM] = 0.7;
    const held = yield* hold(onshape, "/gltf");
    yield* assemblies.sync({ threadId });
    yield* held.reached;
    yield* assemblies.drawWith({
      threadId,
      on: onTab(ROBOT),
      extra: yield* extraOf(world, ["new-1", "new-2"]),
    });
    // The old robot is still whole, with what was placed on it.
    assert.deepEqual((yield* statusOf(assemblies))?.robot, before);
    yield* held.release;
    const after = yield* settled(assemblies);
    assert.deepInclude(after.robot, { revision: after.revision, isWhole: true });
    assert.deepEqual(placedIn(after), ["new-1", "new-2"]);

    // Another assembly has nothing of them.
    onshape.assemblies[SECOND] = [{ name: "Alone", tab: PLATE }];
    yield* assemblies.open({ threadId, url: linkTo(SECOND) });
    assert.deepEqual(placedIn(yield* settled(assemblies)), []);
    assert.deepEqual(yield* world.drawn, ["Alone"]);
  }),
);

robotTest("D4 D5 D6 says what is in the file after a restart, and draws the newest last", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const [one, two] = [yield* extraOf(world, ["new-1"]), yield* extraOf(world, ["new-2"], 0.4)];
    yield* Effect.forEach(
      [one, two],
      (extra) => assemblies.drawWith({ threadId, on: onTab(ROBOT), extra }),
      {
        concurrency: 2,
      },
    );
    const last = yield* settled(assemblies);
    assert.deepEqual(placedIn(last), ["new-2"]);
    assert.deepEqual((yield* world.drawn).slice(4), ["new-2"]);

    const restarted = yield* world.start;
    assert.deepEqual(yield* settled(restarted), last);
    // Nobody has said yet that there are any, so an empty list has to take them away.
    yield* restarted.drawWith({ threadId, on: onTab(ROBOT), extra: NOTHING });
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    // One whose shape is gone is left out, and says so by not being there.
    yield* world.fs.remove(world.fileOf(one.shapes[0]!));
    yield* restarted.drawWith({
      threadId,
      on: onTab(ROBOT),
      extra: {
        pieces: [...one.pieces, { ...two.pieces[0]!, shape: { source: 1, partId: "NEW" } }],
        shapes: [...one.shapes, ...two.shapes],
      },
    });
    assert.deepEqual(placedIn(yield* settled(restarted)), ["new-2"]);
    assert.isFalse((yield* settled(restarted)).isDrawingBroken);
  }),
);

for (const syncFirst of [true, false]) {
  robotTest(
    `Q the newer Sync wins when it answers ${syncFirst ? "before" : "after"} a reopen`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const assemblies = yield* world.start;
        yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
        yield* settled(assemblies);
        // Hold each tab list after the corresponding version has been read.
        onshape.now = id("6");
        const first = yield* hold(onshape, `/m/${onshape.now}/elements`);
        const reopen = yield* Effect.forkChild(
          Effect.result(assemblies.open({ threadId, url: linkTo(ROBOT) })),
        );
        yield* first.reached;
        onshape.now = id("7");
        const second = yield* hold(onshape, `/m/${onshape.now}/elements`);
        const sync = yield* Effect.forkChild(assemblies.sync({ threadId }));
        yield* second.reached;
        if (syncFirst) {
          yield* second.release;
          yield* Fiber.join(sync);
          yield* first.release;
          yield* Fiber.join(reopen);
        } else {
          yield* first.release;
          yield* Fiber.join(reopen);
          yield* second.release;
          yield* Fiber.join(sync);
        }
        yield* settled(assemblies);
        for (const service of [assemblies, yield* world.start]) {
          assert.strictEqual(
            (yield* service.read({ threadId })).assembly.ref.microversionId,
            onshape.now,
          );
        }
      }),
  );
}

for (const tab of [ROBOT, SECOND]) {
  robotTest(
    `Q cancelling a newer Sync while opening the ${tab === ROBOT ? "same" : "other"} tab`,
    (world) =>
      Effect.gen(function* () {
        const { onshape } = world;
        const assemblies = yield* world.start;
        onshape.assemblies[ROBOT] = [{ name: "Plate", tab: PLATE }];
        onshape.assemblies[SECOND] = [{ name: "Arm", tab: ARM }];
        const shape = yield* hold(onshape, "/gltf");
        yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
        yield* shape.reached;
        const list = yield* hold(onshape, `/e/${tab}`);
        const opening = yield* Effect.forkChild(
          Effect.result(assemblies.open({ threadId, url: linkTo(tab) })),
        );
        yield* list.reached;
        onshape.now = id("7");
        const next = yield* hold(onshape, "/gltf");
        yield* assemblies.sync({ threadId });
        yield* next.reached;
        yield* assemblies.cancel({ threadId, revision: yield* revisionOf(assemblies) });
        assert.isNull(yield* statusOf(assemblies));
        yield* list.release;
        yield* Fiber.join(opening);
        if (tab === ROBOT) {
          assert.isNull(yield* statusOf(assemblies));
          assert.isNull(yield* statusOf(yield* world.start));
        } else {
          assert.strictEqual((yield* settled(assemblies)).name, "Robot b");
        }
      }),
  );
}

robotTest("Q a local redraw goes through while Sync reads the assembly list", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    onshape.now = id("7");
    const held = yield* hold(onshape, `/e/${ROBOT}`);
    const sync = yield* Effect.forkChild(assemblies.sync({ threadId }));
    yield* held.reached;
    const extra = yield* extraOf(world, ["new-1"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    const during = yield* settled(assemblies);
    assert.strictEqual(during.revision, before.revision);
    assert.deepEqual(placedIn(during), ["new-1"]);
    yield* held.release;
    yield* Fiber.join(sync);
    const after = yield* settled(assemblies);
    assert.isAbove(after.revision, before.revision);
    assert.deepEqual(placedIn(after), ["new-1"]);
  }),
);

robotTest("Q a cancelled assembly stays closed when a slow Sync answers", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    const shape = yield* hold(onshape, `/e/${MOTOR}/gltf`);
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* shape.reached;
    const held = yield* hold(onshape, `/e/${ROBOT}`);
    const sync = yield* Effect.forkChild(assemblies.sync({ threadId }));
    yield* held.reached;
    yield* assemblies.cancel({ threadId, revision: yield* revisionOf(assemblies) });
    assert.isNull(yield* statusOf(assemblies));
    yield* held.release;
    yield* Fiber.join(sync);
    assert.isNull(yield* statusOf(assemblies));
    assert.isNull(yield* statusOf(yield* world.start));
  }),
);

robotTest("Q a stopped or superseded chat open cannot publish a late assembly list", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    onshape.assemblies[SECOND] = [{ name: "Alone", tab: PLATE }];
    for (const stop of [true, false]) {
      const held = yield* hold(onshape, `/e/${ROBOT}`);
      const opening = yield* Effect.forkChild(
        reasonOf(
          assemblies.open({ threadId, url: linkTo(ROBOT), openingId: "chat" }, () =>
            assert.fail("saved the old list"),
          ),
        ),
      );
      yield* held.reached;
      if (stop) yield* assemblies.cancel({ threadId, openingId: "chat" });
      else yield* assemblies.open({ threadId, url: linkTo(SECOND), openingId: "next" });
      yield* held.release;
      assert.strictEqual(yield* Fiber.join(opening), "no-assembly");
      if (stop) assert.isNull(yield* statusOf(assemblies));
      else assert.strictEqual((yield* settled(assemblies)).name, "Robot b");
    }
  }),
);

robotTest("D8 D10 no half robot after a lost shape, and nothing from another assembly", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const before = yield* settled(assemblies);
    const { sources } = (yield* assemblies.read({ threadId })).assembly;
    yield* loseShape(world, keyOf(sources[1]!));
    onshape.fails = (path) =>
      path.includes("/partstudios/") ? new OnshapeBlockedError({ reason: "limited" }) : null;
    yield* assemblies.sync({ threadId });
    yield* settled(assemblies);
    const extra = yield* extraOf(world, ["new-1"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    assert.deepEqual((yield* settled(assemblies)).robot, before.robot);
    // It comes with the next whole robot.
    onshape.fails = () => null;
    yield* assemblies.sync({ threadId });
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-1"]);

    // Asked for while another assembly is being opened.
    onshape.assemblies[SECOND] = [{ name: "Alone", tab: PLATE }];
    const held = yield* hold(onshape, `/e/${SECOND}`);
    const opening = yield* Effect.forkChild(assemblies.open({ threadId, url: linkTo(SECOND) }));
    yield* held.reached;
    const moved = yield* extraOf(world, ["new-2"]);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: moved });
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-2"]);
    yield* held.release;
    yield* Fiber.join(opening);
    assert.strictEqual(
      yield* reasonOf(assemblies.drawWith({ threadId, on: onTab(ROBOT), extra })),
      "places-changed",
    );
    assert.deepEqual(placedIn(yield* settled(assemblies)), []);
  }),
);

robotTest("D9 draws what changed while the last file was put together", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const [one, two] = [yield* extraOf(world, ["new-1"]), yield* extraOf(world, ["new-2"])];
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: one });
    onshape.now = id("2");
    onshape.lengths[ARM] = 0.7;
    yield* assemblies.sync({ threadId });
    yield* drawingBegins(world);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: two });
    assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-2"]);
    assert.deepEqual((yield* world.drawn).slice(4), ["new-2"]);
  }),
);

robotTest("D11 D12 a drawing that nobody waits for is kept, and a lost shape comes back", (world) =>
  Effect.gen(function* () {
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const extra = yield* extraOf(world, ["new-1"]);
    const file = world.fileOf(extra.shapes[0]!);
    const bytes = yield* world.fs.readFile(file);
    yield* world.fs.remove(file);
    yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra });
    assert.deepEqual(placedIn(yield* settled(assemblies)), []);
    yield* world.fs.writeFile(file, bytes);
    const held = yield* world.holdCleanup;
    const drawing = yield* Effect.forkChild(
      assemblies.drawWith({ threadId, on: onTab(ROBOT), extra }),
    );
    yield* assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.robot?.placed.length === 1),
      Stream.runHead,
    );
    yield* Fiber.interrupt(drawing);
    yield* held.release;
    const { robot: shown } = yield* settled(assemblies);
    assert.deepEqual((yield* settled(yield* world.start)).robot, shown);
  }),
);

robotTest(
  "D13 D16 draws on an empty assembly while it loads, and says when the disk refuses",
  (world) =>
    Effect.gen(function* () {
      const { onshape, fs, fileOf } = world;
      onshape.assemblies[ROBOT] = [];
      const assemblies = yield* world.start;
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      const extra = yield* extraOf(world, ["new-1"]);
      const on = onTab(ROBOT);
      yield* assemblies.drawWith({ threadId, on, extra });
      assert.deepEqual(placedIn(yield* settled(assemblies)), ["new-1"]);
      assert.deepEqual(yield* world.drawn, ["new-1"]);

      const folder = fileOf("").replace(/cad-models.*$/, "cad-assemblies/threads");
      const two = yield* extraOf(world, ["new-1", "new-2"]);
      yield* fs.rename(folder, `${folder}-away`);
      yield* fs.writeFileString(folder, "in the way");
      yield* assemblies.drawWith({ threadId, on, extra: two });
      assert.isTrue((yield* settled(assemblies)).isDrawingBroken);
      yield* fs.remove(folder);
      yield* fs.rename(`${folder}-away`, folder);
      // The same again is enough, and there is no new file for it.
      yield* assemblies.drawWith({ threadId, on, extra: two });
      const status = yield* settled(assemblies);
      assert.isFalse(status.isDrawingBroken);
      assert.deepEqual((yield* settled(yield* world.start)).robot, status.robot);

      // Also when the last of them goes.
      yield* fs.rename(folder, `${folder}-away`);
      yield* fs.writeFileString(folder, "in the way");
      yield* assemblies.drawWith({ threadId, on, extra: NOTHING });
      assert.isTrue((yield* settled(assemblies)).isDrawingBroken);
      yield* fs.remove(folder);
      yield* fs.rename(`${folder}-away`, folder);
      yield* assemblies.drawWith({ threadId, on, extra: NOTHING });
      assert.deepInclude(yield* settled(assemblies), { isDrawingBroken: false, robot: null });
      assert.isNull((yield* settled(yield* world.start)).robot);
    }),
);

robotTest("D17 lets go of a part's shape once the last source turned out to be empty", (world) =>
  Effect.gen(function* () {
    const { onshape, fs, fileOf } = world;
    onshape.assemblies[ROBOT] = [...robot, { name: "Sketch", tab: SECOND }];
    onshape.status = (path) => (path.includes(`/e/${SECOND}/`) ? 400 : 200);
    const held = yield* hold(onshape, `/e/${SECOND}/gltf`);
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* held.reached;
    const extra = yield* extraOf(world, ["new-1"]);
    for (const now of [extra, NOTHING])
      yield* assemblies.drawWith({ threadId, on: onTab(ROBOT), extra: now });
    const records = `${fileOf("").replace(/\/[^/]*$/, "")}/threads`;
    const inUse = Effect.gen(function* () {
      const [name] = yield* fs.readDirectory(records);
      return JSON.parse(yield* fs.readFileString(`${records}/${name}`)).assembly.shapes;
    });
    assert.include(yield* inUse, extra.shapes[0]);
    yield* held.release;
    assert.isTrue((yield* settled(assemblies)).robot?.isWhole);
    assert.notInclude(yield* inUse, extra.shapes[0]);
  }),
);

robotTest(
  "W2 W3 W7 finds a Part Studio of its own document to send what is placed through",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      // The motor's document is another one. The arm's tab makes one kind of part, the plate's two.
      onshape.assemblies[ROBOT] = [...robot, { name: "Rib", tab: PLATE, partId: "RIB" }];
      onshape.assemblies[SECOND] = robot.filter(({ isLinked }) => isLinked);
      onshape.studios = [];
      const assemblies = yield* world.start;
      const studioFor = (tab: string, ...tried: ReadonlyArray<string>) =>
        assemblies.studioFor({
          threadId,
          on: onTab(tab),
          tried: tried.map((one) => OnshapeElementId.make(one)),
        });
      yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
      yield* settled(assemblies);
      const asked = onshape.calls.length;
      assert.strictEqual(yield* studioFor(ROBOT), ARM);
      assert.strictEqual(yield* studioFor(ROBOT, ARM), PLATE);
      // That is known here, without asking Onshape.
      assert.lengthOf(onshape.calls, asked);
      assert.isNull(yield* studioFor(ROBOT, ARM, PLATE));
      // One that the robot has no part of.
      onshape.studios = [ARM, PLATE, SPARE];
      onshape.now = id("7");
      assert.strictEqual(yield* studioFor(ROBOT, ARM, PLATE), SPARE);
      assert.strictEqual(yield* reasonOf(studioFor(SECOND)), "places-changed");

      onshape.studios = [];
      yield* assemblies.open({ threadId, url: linkTo(SECOND) });
      yield* settled(assemblies);
      assert.isNull(yield* studioFor(SECOND));
      // Somebody adds one, and nobody has synced since.
      onshape.studios = [PLATE];
      onshape.now = id("8");
      assert.strictEqual(yield* studioFor(SECOND), PLATE);
    }),
);

const fastened = {
  id: "M",
  featureType: "mate",
  suppressed: false,
  status: "OK",
  featureData: {
    name: "Fastened 1",
    mateType: "FASTENED",
    matedEntities: ["Left", "Right"].map((path) => ({ matedOccurrence: [path] })),
  },
};

// Opening can wait on mate states, publish incomplete mates, fetch a kept tab,
// or ask again for a shape that arrived before the assembly was saved.
robotTest("P1.17 starts missing shapes while mates are pending and joins those reads", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    const assemblies = yield* world.start;
    onshape.mates = [fastened];
    onshape.tabVersions = { [PLATE]: id("3"), [ARM]: id("4") };
    const held = yield* hold(onshape, `/e/${ROBOT}/features`);
    const opened = yield* Effect.forkScoped(assemblies.open({ threadId, url: linkTo(ROBOT) }));
    yield* held.reached;
    yield* untilReads(shapeReads, 3);
    assert.isNull(yield* statusOf(assemblies));
    yield* held.release;
    yield* Fiber.join(opened);
    assert.deepEqual((yield* settled(assemblies)).shapes, ["ready", "ready", "ready"]);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    assert.lengthOf(shapeReads(), 3);
    assert.lengthOf((yield* assemblies.read({ threadId })).assembly.mates!.features, 1);

    // Another document version, same tab versions and surroundings.
    onshape.now = id("7");
    const other = ThreadId.make("another");
    yield* assemblies.open({ threadId: other, url: linkTo(ROBOT) });
    assert.deepEqual((yield* settled(assemblies, other)).shapes, ["ready", "ready", "ready"]);
    assert.lengthOf(shapeReads(), 3);
  }),
);

// A refusal can be remembered for the wrong tab or configuration, forgotten on
// restart, or prevent us falling back to FINE when tolerance no longer works.
robotTest("P1.18 remembers a missing FINE level across versions and recovers", (world) =>
  Effect.gen(function* () {
    const { onshape, shapeReads } = world;
    onshape.unprepared = [ARM];
    onshape.lacks = "FINE";
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* settled(assemblies);
    const levels = (tab: string) =>
      shapeReads()
        .filter(({ path }) => path.includes(tab))
        .map(({ query }) => query?.["precomputedLevelOfDetail"] ?? "tolerance");
    assert.deepEqual(levels(ARM), ["FINE", "tolerance"]);
    const restarted = yield* world.start;
    onshape.now = id("6");
    yield* restarted.sync({ threadId });
    assert.deepEqual((yield* settled(restarted)).shapes, ["ready", "ready", "ready"]);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    assert.deepEqual(levels(ARM), ["FINE", "tolerance", "tolerance"]);
    assert.deepEqual(levels(PLATE), ["FINE", "FINE"]);
    assert.lengthOf(
      onshape.calls.filter(({ path }) => path.endsWith(`/e/${ARM}/tessellatededges`)),
      1,
    );
    onshape.unprepared = [];
    onshape.now = id("7");
    onshape.fails = (path, query) =>
      path.includes(ARM) && query?.["angleTolerance"]
        ? new OnshapeTooLargeError({ limitBytes: 1 })
        : null;
    yield* restarted.sync({ threadId });
    assert.deepEqual((yield* settled(restarted)).shapes, ["ready", "ready", "ready"]);
    assert.deepEqual(yield* world.drawn, ["Motor", "Left", "Right", "Arm"]);
    assert.deepEqual(levels(ARM).slice(-2), ["tolerance", "FINE"]);
    onshape.now = id("8");
    yield* restarted.sync({ threadId });
    yield* settled(restarted);
    assert.deepEqual(levels(ARM).slice(-2), ["FINE", "FINE"]);
  }),
);

robotTest("a mate that moved nothing is a change, and is still there after a restart", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.mates = [fastened];
    const assemblies = yield* world.start;
    yield* assemblies.open({ threadId, url: linkTo(ROBOT) });
    const { revision } = yield* settled(assemblies);
    yield* assemblies.sync({ threadId });
    assert.strictEqual((yield* settled(assemblies)).revision, revision);
    onshape.mates = [{ ...fastened, suppressed: true }];
    yield* assemblies.sync({ threadId });
    assert.isAbove((yield* settled(assemblies)).revision, revision);
    const kept = (yield* assemblies.read({ threadId })).assembly;
    assert.isTrue(kept.mates?.features[0]?.isOff);
    const restarted = yield* world.start;
    assert.deepEqual((yield* restarted.read({ threadId })).assembly, kept);
  }),
);
