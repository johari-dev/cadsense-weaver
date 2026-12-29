import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CadBatchId,
  type CadOperation,
  CadRequestError,
  OnshapeBlockedError,
  type OnshapeCall,
  type OnshapeError,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeWorkspaceId,
  OnshapeFeature,
  OnshapeMicroversionId,
  OnshapeUnavailableError,
  OnshapeUserId,
  ThreadId,
  RunId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as TurnNotes from "../../orchestration-v2/TurnNotes.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as CadRequests from "../mirror/CadRequests.ts";
import { filesDirectory } from "../mirror/LocalCopies.ts";
import * as CadModels from "../models/CadModels.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import { syntheticGlb, syntheticTessellation } from "../models/syntheticTessellation.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPartAndRobot from "./CadPartAndRobot.ts";
import * as CadPlacedDrawing from "./CadPlacedDrawing.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";
import * as CadPlacedSends from "./CadPlacedSends.ts";
import { placeOf } from "./readAssembly.ts";

// Everything but Onshape is real. The letters are of the list of failures, at the first scenario for each.

const id = (digits: string) => digits.repeat(24 / digits.length);
const [DOCUMENT, WORKSPACE, ROBOT, PLATE, ARM, LOOSE] = ["d", "9", "a", "4", "5", "6"].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const linkTo = (tab: string) =>
  `https://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${tab}`;
const threadId = ThreadId.make("part and robot");
const accountId = OnshapeUserId.make(id("c"));
const UNMOVED = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const extrude = (depth: number, more: object = {}) => ({
  btType: "BTMFeature-134",
  featureId: "FEATURE",
  featureType: "extrude",
  name: "Heel",
  namespace: "",
  parameters: [
    { btType: "BTMParameterQuantity-147", parameterId: "depth", expression: `${depth} mm` },
  ],
  ...more,
});

const makeOnshape = () => {
  let version = 0;
  const onshape = {
    /** How long the heel of each part is, in millimeters. */
    heels: { [PLATE]: 110, [ARM]: 50, [LOOSE]: 20 } as Record<string, number>,
    /** What else is in the plate's one feature. */
    more: {} as object,
    makers: null as Record<string, string[]> | null,
    extra: [] as object[],
    tables: {} as Record<string, ReadonlyArray<object>>,
    now: "",
    tabVersions: {} as Record<string, string>,
    /** The same at each version of the document. */
    tabsAt: new Map<string, Record<string, string>>(),
    saysVersions: true,
    calls: [] as Array<OnshapeCall>,
    account: accountId,
    remaining: "99",
    before: (_path: string): Effect.Effect<void> => Effect.void,
    /** Once Onshape has looked, and before its answer is here. */
    after: (_path: string): Effect.Effect<void> => Effect.void,
    fails: (_path: string): OnshapeError | null => null,
    /** Somebody saves, and only these tabs change. */
    save: (...tabs: ReadonlyArray<string>) => {
      version += 1;
      onshape.now = (0xabc000 + version).toString(16).padStart(24, "0");
      for (const tab of tabs) onshape.tabVersions[tab] = onshape.now;
      onshape.tabsAt.set(onshape.now, { ...onshape.tabVersions });
    },
  };
  onshape.save(ROBOT, PLATE, ARM, LOOSE);
  const part = (name: string, tab: string) => ({
    id: name,
    name: `${name} <1>`,
    type: "Part",
    suppressed: false,
    partId: "PART",
    documentId: DOCUMENT,
    documentMicroversion: onshape.now,
    elementId: tab,
    fullConfiguration: "default",
  });
  const answer = (path: string) => {
    const tab = /\/e\/([0-9a-f]{24})/.exec(path)?.[1] ?? "";
    const heel = onshape.heels[tab] ?? 0;
    const shape = () =>
      syntheticTessellation([
        {
          id: "PART",
          size: [heel / 1000, 0.08, 0.006],
          holes: 1,
          segments: 8,
          position: [0, 0, 0],
        },
      ]);
    if (path.endsWith("/currentmicroversion")) return { body: { microversion: onshape.now } };
    if (path.startsWith("/assemblies/")) {
      const place = { documentId: DOCUMENT, documentMicroversion: onshape.now, elementId: ROBOT };
      const instances = [part("Plate", PLATE), part("Arm", ARM)];
      const occurrences = instances.map((one) => ({ path: [one.id], transform: UNMOVED }));
      return {
        body: { rootAssembly: { ...place, instances, occurrences }, subAssemblies: [] },
      };
    }
    if (path.endsWith("/elements"))
      return {
        body: [ROBOT, PLATE, ARM, LOOSE].map((one) => ({
          id: one,
          name: `Tab ${one[0]}`,
          elementType: one === ROBOT ? "ASSEMBLY" : "PARTSTUDIO",
          ...(onshape.saysVersions && {
            microversionId: onshape.tabsAt.get(path.split("/")[5] ?? "")?.[one],
          }),
        })),
      };
    if (path.endsWith("/variables"))
      return {
        body: [
          ...(onshape.tables[tab] ?? []),
          {
            variableStudioReference: null,
            variables: [
              {
                name: "heel",
                type: "LENGTH",
                expression: `${heel} mm`,
                value: `${heel / 1000} meter`,
                description: "",
              },
            ],
          },
        ],
      };
    if (path.endsWith("/features"))
      return {
        body: {
          isComplete: true,
          features: [extrude(heel, tab === PLATE ? onshape.more : {}), ...onshape.extra],
          featureStates: {},
          serializationVersion: "1.2.26",
          libraryVersion: 3149,
        },
      };
    if (path.endsWith("/featurescript") && onshape.makers)
      return {
        body: {
          result: {
            value: Object.entries(onshape.makers).map(([key, ids]) => ({
              key: { value: key },
              value: { value: ids.map((value) => ({ value })) },
            })),
          },
        },
      };
    if (path.endsWith("/featurescriptrepresentation"))
      return { bytes: new TextEncoder().encode("[]") };
    if (path.endsWith("/gltf")) return { bytes: syntheticGlb(shape().faces) };
    if (path.endsWith("/tessellatededges"))
      return { bytes: new TextEncoder().encode(JSON.stringify(shape().edges)) };
    if (path.startsWith("/parts/"))
      return { body: [{ partId: "PART", name: "Part", bodyType: "solid" }] };
    return null;
  };
  const bridge = OnshapeBridge.OnshapeBridge.of({
    call: (call) =>
      Effect.gen(function* () {
        const { path } = call;
        onshape.calls.push(call);
        yield* onshape.before(path);
        const error = onshape.fails(path);
        if (error) return yield* error;
        const found = answer(path);
        yield* onshape.after(path);
        const headers = { "x-api-version": "v17", "x-rate-limit-remaining": onshape.remaining };
        return found === null
          ? { status: 400, headers, body: {} }
          : { status: 200, headers, ...found };
      }),
    session: Stream.suspend(() =>
      Stream.make({ _tag: "signed-in", accountId: onshape.account, name: "Someone" } as const),
    ),
  });
  return { onshape, bridge: OnshapeBridge.withReadBudget(bridge) };
};

const decodeFeature = Schema.decodeUnknownSync(OnshapeFeature);
const longer = (depth: number): CadOperation => ({
  _tag: "update-feature",
  feature: decodeFeature(extrude(depth)),
});

/** Moves the clock on in small steps meanwhile, because the panel is told of several changes at once. */
const passTime = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    work,
    TestClock.adjust("100 millis").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("20 millis"))),
      Effect.forever,
    ),
  );

const makeWorld = Effect.gen(function* () {
  const { onshape, bridge } = makeOnshape();
  /** What comes between a look at the part and what is done about it. */
  const hooks = {
    afterLook: (): Effect.Effect<void> => Effect.void,
    prepare: (_tab: string): Effect.Effect<void> => Effect.void,
  };
  const context = yield* Layer.build(
    CadPlacedSends.layer.pipe(
      Layer.provide(CadPlacedDrawing.layer),
      Layer.provide(CadPlacedParts.layer),
      Layer.provideMerge(
        CadPartAndRobot.layer.pipe(
          Layer.provide(
            Layer.effect(CadLocalRebuilds.CadLocalRebuilds)(
              Effect.map(CadLocalRebuilds.CadLocalRebuilds, (real) => ({
                ...real,
                preparePart: ({ source }) => hooks.prepare(source.elementId),
              })),
            ),
          ),
          Layer.provide(
            Layer.effect(CadMirror.CadMirror)(
              Effect.map(CadMirror.CadMirror, (real) => ({
                ...real,
                readDraft: (input) =>
                  real.readDraft(input).pipe(Effect.onExit(() => Effect.suspend(hooks.afterLook))),
              })),
            ),
          ),
        ),
      ),
      Layer.provideMerge(TurnNotes.layer),
      Layer.provideMerge(CadAssemblies.layer),
      Layer.provide(CadLocalRebuilds.layer),
      Layer.provideMerge(
        CadMirror.layer.pipe(
          Layer.provideMerge(CadRequests.layer.pipe(Layer.provide(ProjectionStore.layer))),
        ),
      ),
      Layer.provideMerge(CadModels.layer),
      Layer.provideMerge(Layer.succeed(OnshapeBridge.OnshapeBridge)(bridge)),
      Layer.provide(AssetSigner.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cad-part-and-robot-" }),
      ),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const mirror = Context.get(context, CadMirror.CadMirror);
  const assemblies = Context.get(context, CadAssemblies.CadAssemblies);
  const together = Context.get(context, CadPartAndRobot.CadPartAndRobot);
  const draft = mirror.readDraft({ threadId });
  /** What the panel is told, once nothing is being read any more. */
  const status = together.partStatus({ threadId }).pipe(
    Stream.filter(({ syncing }) => !syncing),
    Stream.runHead,
    Effect.map((now) => Option.getOrThrow(now).copy),
  );
  const robotIs = assemblies.status({ threadId }).pipe(
    Stream.filter((now) => now?.isLoading === false),
    Stream.runHead,
  );
  return {
    onshape,
    hooks,
    models: Context.get(context, CadModels.CadModels),
    message: Context.get(context, TurnNotes.TurnNotes).of({
      threadId,
      runId: RunId.make("message"),
    }),
    mirror,
    restartMirror: Layer.build(CadMirror.layer).pipe(
      Effect.provide(context),
      Effect.map(Context.get(CadMirror.CadMirror)),
    ),
    assemblies,
    together,
    /** As a send does it once its new parts are in Onshape. */
    refreshForSend: assemblies.read({ threadId }).pipe(
      Effect.flatMap(({ assembly }) =>
        Context.get(context, CadPlacedSends.CadPlacedSends).refresh({
          threadId,
          on: placeOf(assembly),
        }),
      ),
    ),
    draft,
    status,
    path: Context.get(context, Path.Path),
    fs: Context.get(context, FileSystem.FileSystem),
    config: Context.get(context, ServerConfig.ServerConfig),
    heel: draft.pipe(
      Effect.map(({ variableTables, workingFeatures }) => ({
        variable: variableTables[0]?.variables[0]?.expression,
        feature: JSON.stringify(workingFeatures).match(/(\d+) mm/)?.[1],
      })),
    ),
    open: (tab: string) => together.openPart({ threadId, url: linkTo(tab) }),
    /** Whether the robot is drawn from this version of the document. */
    robotShows: assemblies
      .readFrom({ threadId })
      .pipe(Effect.map((robot) => robot?.ref.microversionId as string | undefined)),
    robotLag: together.lags({ threadId }).pipe(Effect.map(({ robot }) => robot)),
    robotStatus: together.robotStatus({ threadId }).pipe(
      Stream.filter((now) => now?.isLoading === false),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
    openRobot: together
      .openRobot({ threadId, url: linkTo(ROBOT) })
      .pipe(Effect.andThen(robotIs), Effect.asVoid),
    /** As the user clicks it in the robot. Ends when the part has been looked after too. */
    syncRobot: Effect.gen(function* () {
      yield* together.syncRobot({ threadId });
      yield* robotIs;
      return yield* together.partLag({ threadId });
    }),
    /** Waits for the panel to hear of another draft, without asking for one. */
    isNewerThan: (revision: number) =>
      together.partStatus({ threadId }).pipe(
        Stream.filter(({ copy }) => copy !== null && copy.draftRevision > revision),
        Stream.runHead,
        passTime,
      ),
    edit: (depth: number) =>
      draft.pipe(
        Effect.flatMap(({ revision }) =>
          mirror.updateDraft({ threadId, revision, operations: [longer(depth)] }, "user"),
        ),
      ),
    /** What was asked about one tab since the last look, by the end of each path. */
    askedOf: (tab: string) => {
      const asked = onshape.calls.filter(({ path }) => path.includes(`/e/${tab}/`));
      onshape.calls.length = 0;
      return asked.map(({ path }) => path.split("/").at(-1));
    },
  };
});
type World = Effect.Success<typeof makeWorld>;
const scenario = <E>(title: string, run: (world: World) => Effect.Effect<void, E, Scope.Scope>) =>
  it.effect(title, () => makeWorld.pipe(Effect.flatMap(run), Effect.scoped));

const OLD = { variable: "110 mm", feature: "110" };
const NEW = { variable: "88 mm", feature: "88" };
/** The plate is open beside the robot. Then somebody makes its heel shorter in Onshape. */
const shortenInOnshape = Effect.fnUntraced(function* ({ onshape, open, openRobot }: World) {
  yield* open(PLATE);
  yield* openRobot;
  onshape.heels[PLATE] = 88;
  onshape.save(PLATE);
  onshape.calls.length = 0;
});

// Reading the part again is optional. A damaged part cannot fail a successful assembly Sync.
scenario("robot Sync still succeeds with an unreadable part", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    const files = filesDirectory(world.path, world.config.stateDir, threadId);
    yield* world.fs.writeFileString(world.path.join(files, "..", "local-copy.json"), "{");
    yield* world.together.syncRobot({ threadId });
    assert.strictEqual(yield* world.robotShows, world.onshape.now);
  }),
);

// A failed deferred read leaves a copy already on the robot's version. Sync
// must restore just that reference without replacing the unsent draft.
scenario("robot Sync retries a missing reference once on the same base", (world) =>
  Effect.gen(function* () {
    yield* world.open(PLATE);
    yield* world.openRobot;
    yield* world.edit(95);
    const before = yield* world.draft;
    const base = before.manifest!.source;
    yield* world.models.dropSynced({ threadId, base, partsWithoutShape: null, isSamePart: true });
    assert.propertyVal(yield* world.models.shapesOf(threadId, base), "referencePending", true);
    world.askedOf(PLATE);
    yield* world.syncRobot;
    yield* world.status;
    assert.isDefined((yield* world.models.shapesOf(threadId, base)).shapeModelId);
    assert.deepEqual(yield* world.draft, before);
    assert.include(world.askedOf(PLATE), "gltf");
    yield* world.syncRobot;
    yield* world.status;
    assert.notInclude(world.askedOf(PLATE), "gltf");
  }),
);

// A: a part keeps the sizes from before a robot sync, and nobody is told: neither the user nor an agent.
scenario("A after a robot sync the open part has the new sizes, without another sync", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    assert.deepEqual(yield* world.heel, OLD);
    assert.isNull(yield* world.syncRobot);
    assert.deepEqual(yield* world.heel, NEW);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

scenario("A so it does when only the panel looks, and no agent asks", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    const { revision } = yield* world.draft;
    yield* world.together.syncRobot({ threadId });
    yield* world.isNewerThan(revision);
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario("A a robot that is opened from its link does the same", (world) =>
  Effect.gen(function* () {
    yield* world.open(PLATE);
    world.onshape.heels[PLATE] = 88;
    world.onshape.save(PLATE);
    const { revision } = yield* world.draft;
    yield* world.openRobot;
    yield* world.isNewerThan(revision);
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario("A robot that is synced again while the part is being read is followed too", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const first = onshape.now;
    // Only the part asks who made the faces. Let the robot finish its shared download.
    onshape.before = (path) =>
      path.endsWith(`/m/${first}/e/${PLATE}/featurescript`)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    yield* together.syncRobot({ threadId });
    yield* Deferred.await(reached);
    yield* TestClock.adjust("1 second");
    onshape.heels[PLATE] = 77;
    onshape.save(PLATE);
    yield* together.syncRobot({ threadId });
    const waiting = yield* Effect.forkChild(together.partLag({ threadId }));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(released, undefined);
    assert.isNull(yield* Fiber.join(waiting));
    assert.deepEqual(yield* world.heel, { variable: "77 mm", feature: "77" });
  }),
);

scenario("A so it does when a send reads the robot again", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    const { revision } = yield* world.draft;
    yield* world.refreshForSend;
    yield* world.isNewerThan(revision);
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario("A robot that is synced just before the part's reading ends is looked at again", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    // For a change to another tab, a part like this is read too, and nobody is told when that fails.
    onshape.more = { featureType: "importDerived" };
    yield* world.open(PLATE);
    yield* world.openRobot;
    assert.isNull(yield* together.partLag({ threadId }));
    onshape.save(ARM);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    let isFirst = true;
    onshape.before = (path) =>
      isFirst && path.endsWith("/variables")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    onshape.fails = (path) => {
      if (!isFirst || !path.endsWith("/variables")) return null;
      isFirst = false;
      return new OnshapeUnavailableError({ maybeSent: false });
    };
    yield* together.syncRobot({ threadId });
    yield* Deferred.await(reached);
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    yield* together.syncRobot({ threadId });
    const waiting = yield* Effect.forkChild(together.partLag({ threadId }));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(released, undefined);
    assert.isNull(yield* Fiber.join(waiting));
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario("A a robot that is synced while the part is opened is followed too", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* world.openRobot;
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    // The part's own reading has its sizes already, and waits long for the shape.
    onshape.before = (path) =>
      path.includes(`/e/${PLATE}/gltf`)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    const opening = yield* Effect.forkChild(world.open(PLATE));
    yield* Deferred.await(reached);
    yield* TestClock.adjust("1 second");
    onshape.before = () => Effect.void;
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    assert.isNull(yield* world.syncRobot);
    yield* Deferred.succeed(released, undefined);
    yield* Fiber.join(opening);
    const { revision } = yield* world.draft;
    assert.deepEqual(yield* world.heel, OLD);
    yield* world.isNewerThan(revision);
    assert.deepEqual(yield* world.heel, NEW);
    assert.isNull(yield* together.partLag({ threadId }));
  }),
);

// B: Onshape is asked for a part that did not change, or for one that is not on the robot.
scenario("B asks nothing about the part when another tab changed", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* shortenInOnshape(world);
    yield* world.syncRobot;
    onshape.heels[ARM] = 60;
    onshape.save(ARM);
    onshape.calls.length = 0;
    assert.isNull(yield* world.syncRobot);
    assert.notInclude(
      onshape.calls.map(({ path }) => path.split("/").at(-1)),
      "currentmicroversion",
    );
    // Only whether its shape can be from another tab, which is asked once.
    assert.deepEqual(world.askedOf(PLATE), ["features"]);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

scenario("B leaves a part alone that is not on the robot", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.open(LOOSE);
    yield* world.openRobot;
    onshape.heels[LOOSE] = 30;
    onshape.save(LOOSE);
    onshape.calls.length = 0;
    assert.isNull(yield* world.syncRobot);
    assert.deepEqual(world.askedOf(LOOSE), []);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

// C: work that nobody sent is lost, also when it begins while the part is being read.
scenario("C work that nobody sent stays, and everybody is told", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    yield* world.edit(95);
    const before = yield* world.draft;
    assert.strictEqual(yield* world.syncRobot, "has-work");
    assert.deepEqual(yield* world.draft, before);
    assert.strictEqual((yield* world.status)?.isOlderThanRobot, true);
    // Not read either, because it is refused before that.
    world.onshape.calls.length = 0;
    assert.strictEqual(yield* world.together.partLag({ threadId }), "has-work");
    assert.deepEqual(world.askedOf(PLATE), []);
    // The user agrees to lose it, as before.
    yield* world.mirror.sync({ threadId, discardRevision: before.revision });
    assert.deepEqual(yield* world.heel, NEW);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

scenario("C so do versions that undo leads to", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    yield* world.edit(95);
    yield* world.edit(110);
    assert.deepEqual((yield* world.draft).operations, []);
    const history = yield* world.mirror.readHistory({ threadId });
    assert.strictEqual(yield* world.syncRobot, "has-work");
    assert.deepEqual(yield* world.mirror.readHistory({ threadId }), history);
  }),
);

scenario("C work that begins while the part is being read stays too", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    onshape.before = (path) =>
      path.endsWith(`/m/${onshape.now}/e/${PLATE}/features`)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    yield* together.syncRobot({ threadId });
    yield* Deferred.await(reached);
    // An agent can read and edit this draft while Onshape still owes us the feature list.
    const local = yield* TestClock.withLive(
      together.partLag({ threadId }, "local").pipe(Effect.timeout("3 seconds")),
    );
    assert.strictEqual(local, "being-read");
    yield* world.edit(95);
    const edited = yield* world.draft;
    yield* Deferred.succeed(released, undefined);
    assert.strictEqual(yield* together.partLag({ threadId }), "has-work");
    assert.deepEqual(yield* world.draft, edited);
    assert.strictEqual((yield* world.status)?.isOlderThanRobot, true);
  }),
);

scenario(
  "C a part that is opened meanwhile is not read again in the place of the old one",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      onshape.before = (path) =>
        path.includes(`/e/${LOOSE}/gltf`)
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
          : Effect.void;
      const opening = yield* Effect.forkChild(world.open(LOOSE));
      yield* Deferred.await(reached);
      yield* together.syncRobot({ threadId });
      yield* Effect.yieldNow;
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.join(opening);
      assert.isNull(yield* together.partLag({ threadId }));
      const reads = world.askedOf(LOOSE).filter((asked) => asked === "variables");
      assert.lengthOf(reads, 1);
      assert.strictEqual((yield* world.draft).manifest?.source.elementId as string, LOOSE);
    }),
);

// D: the sync fails half way or there is no connection, and the old part passes for the new one.
for (const [what, failure, isPart] of [
  ["there is no connection", new OnshapeUnavailableError({ maybeSent: false }), () => true],
  [
    "Onshape stops half way",
    new OnshapeBlockedError({ reason: "limited" }),
    (path: string) => path.endsWith("/gltf"),
  ],
] as const)
  scenario(`D the part stays old, and says so, when ${what}`, (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      // Let the robot finish first, so its successful download cannot serve the part.
      const ready = yield* Deferred.make<void>();
      onshape.before = (path) =>
        path.endsWith("/currentmicroversion") ? Deferred.await(ready) : Effect.void;
      yield* together.syncRobot({ threadId });
      yield* world.robotStatus.pipe(passTime);
      onshape.fails = (path) => (isPart(path) ? failure : null);
      yield* Deferred.succeed(ready, undefined);
      assert.strictEqual(yield* together.partLag({ threadId }), "not-read");
      assert.deepEqual(yield* world.heel, OLD);
      assert.strictEqual((yield* world.status)?.isOlderThanRobot, true);
      onshape.fails = () => null;
      // Whoever uses it next tries again.
      assert.isNull(yield* together.partLag({ threadId }));
      assert.deepEqual(yield* world.heel, NEW);
      assert.notProperty(yield* world.status, "isOlderThanRobot");
    }),
  );

scenario("D a robot sync that fails changes nothing about the part", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    world.onshape.fails = (path) =>
      path.startsWith("/assemblies/") ? new OnshapeBlockedError({ reason: "limited" }) : null;
    yield* Effect.flip(world.together.syncRobot({ threadId }));
    assert.isNull(yield* world.together.partLag({ threadId }));
    assert.deepEqual(world.askedOf(PLATE), []);
    assert.deepEqual(yield* world.heel, OLD);
  }),
);

// E: a copy from before tabs had versions is taken for a new one.
scenario("E a copy without a tab version is read again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.saysVersions = false;
    yield* world.open(PLATE);
    onshape.saysVersions = true;
    yield* world.openRobot;
    assert.notProperty((yield* world.draft).manifest, "tabVersion");
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    assert.isNull(yield* world.syncRobot);
    assert.deepEqual(yield* world.heel, NEW);
    assert.strictEqual(
      (yield* world.draft).manifest?.tabVersion as string,
      onshape.tabVersions[PLATE],
    );
  }),
);

scenario(
  "E a copy without one, with work in it, is not called older for another tab's change",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      onshape.saysVersions = false;
      yield* world.open(PLATE);
      onshape.saysVersions = true;
      yield* world.openRobot;
      yield* world.edit(95);
      const before = yield* world.draft;
      onshape.save(ARM);
      // For a panel that was open all the time, too.
      let last: unknown = null;
      const watching = yield* Effect.forkChild(
        world.together
          .partStatus({ threadId })
          .pipe(Stream.runForEach(({ copy }) => Effect.sync(() => void (last = copy)))),
      );
      yield* Effect.yieldNow;
      assert.isNull(yield* world.syncRobot);
      yield* passTime(Effect.repeat(world.status, { times: 5 }));
      assert.notProperty(last, "isOlderThanRobot");
      yield* Fiber.interrupt(watching);
      assert.deepEqual((yield* world.draft).workingFeatures, before.workingFeatures);
      // Its own change is one all the same.
      onshape.save(PLATE);
      assert.strictEqual(yield* world.syncRobot, "has-work");
    }),
);

scenario("E a robot that was saved without them asks for them once", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* world.open(PLATE);
    yield* world.openRobot;
    yield* world.edit(95);
    const before = yield* world.draft;
    // Nothing of the part changed. Onshape does not list the tabs for the sync, and then it does.
    onshape.save(ARM);
    let lists = 0;
    onshape.fails = (path) =>
      path.endsWith("/elements") && (lists += 1) === 1
        ? new OnshapeUnavailableError({ maybeSent: false })
        : null;
    assert.isNull(yield* world.syncRobot);
    assert.strictEqual(lists, 2);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
    assert.isNull(yield* world.together.partLag({ threadId }));
    assert.strictEqual(lists, 2);
    assert.deepEqual(yield* world.draft, before);
    // Its own change is one all the same.
    onshape.save(PLATE);
    lists = 0;
    assert.strictEqual(yield* world.syncRobot, "has-work");
    assert.strictEqual((yield* world.status)?.isOlderThanRobot, true);
  }),
);

scenario("E a part with something from another tab is read again at the same version", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.more = { featureType: "importDerived" };
    yield* world.open(PLATE);
    yield* world.openRobot;
    onshape.save(ARM);
    onshape.calls.length = 0;
    assert.isNull(yield* world.syncRobot);
    assert.include(world.askedOf(PLATE), "variables");
    // With work in it, nothing in front of the user is old, so nobody is alarmed.
    yield* world.edit(95);
    onshape.save(ARM);
    assert.isNull(yield* world.syncRobot);
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

// F: two that ask at once read Onshape twice, or an agent waits for ever.
scenario("F two that ask at once read the part once", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    yield* world.together.syncRobot({ threadId });
    const lag = world.together.partLag({ threadId });
    assert.deepEqual(yield* Effect.all([lag, lag, lag], { concurrency: 3 }), [null, null, null]);
    const reads = world.onshape.calls.filter(({ path }) => path.endsWith("/variables"));
    assert.lengthOf(reads, 1);
  }),
);

scenario(
  "F an agent that waited hears of a failure the next time, and not only that it goes on",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      onshape.before = (path) =>
        path.endsWith("/variables")
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
          : Effect.void;
      onshape.fails = (path) =>
        path.endsWith("/variables") ? new OnshapeUnavailableError({ maybeSent: false }) : null;
      yield* together.syncRobot({ threadId });
      yield* Deferred.await(reached);
      for (const _again of [1, 2]) {
        const waiting = yield* Effect.forkChild(together.partLag({ threadId }));
        yield* TestClock.adjust("16 seconds");
        assert.strictEqual(yield* Fiber.join(waiting), "being-read");
      }
      const asked = () => onshape.calls.filter(({ path }) => path.endsWith("/variables")).length;
      assert.strictEqual(asked(), 1);
      yield* Deferred.succeed(released, undefined);
      yield* world.status;
      assert.strictEqual(yield* together.partLag({ threadId }), "not-read");
      assert.strictEqual(asked(), 1);
      onshape.fails = () => null;
      assert.isNull(yield* together.partLag({ threadId }));
      assert.deepEqual(yield* world.heel, NEW);
    }),
);

scenario("F a failure is forgotten once the user has synced the part", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    onshape.before = (path) =>
      path.endsWith("/variables")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    onshape.fails = (path) =>
      path.endsWith("/variables") ? new OnshapeUnavailableError({ maybeSent: false }) : null;
    yield* together.syncRobot({ threadId });
    yield* Deferred.await(reached);
    const waiting = yield* Effect.forkChild(together.partLag({ threadId }));
    yield* TestClock.adjust("16 seconds");
    assert.strictEqual(yield* Fiber.join(waiting), "being-read");
    yield* Deferred.succeed(released, undefined);
    yield* world.status;
    onshape.fails = () => null;
    yield* world.mirror.sync({ threadId });
    assert.isNull(yield* together.partLag({ threadId }));
  }),
);

scenario("F an agent does not wait for ever, and the reading goes on", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    onshape.before = (path) =>
      path.endsWith("/variables")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    yield* together.syncRobot({ threadId });
    yield* Deferred.await(reached);
    const waiting = yield* Effect.forkChild(together.partLag({ threadId }));
    yield* TestClock.adjust("16 seconds");
    assert.strictEqual(yield* Fiber.join(waiting), "being-read");
    yield* Deferred.succeed(released, undefined);
    assert.isNull(yield* together.partLag({ threadId }));
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

// G: a part that is newer than the robot is called older.
scenario("G a part that was synced after the robot is not older", (world) =>
  Effect.gen(function* () {
    yield* shortenInOnshape(world);
    yield* TestClock.adjust("1 minute");
    yield* world.mirror.sync({ threadId });
    world.onshape.calls.length = 0;
    assert.isNull(yield* world.together.partLag({ threadId }));
    // The robot is read then, and not the part.
    assert.notInclude(world.askedOf(PLATE), "variables");
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

scenario(
  "G nor is one newer that was read while Onshape changed and the robot was synced",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      // The part's own sync has its sizes already, and waits long for the shape.
      onshape.before = (path) =>
        path.includes(`/e/${PLATE}/gltf`)
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
          : Effect.void;
      const syncing = yield* Effect.forkChild(world.mirror.sync({ threadId }));
      yield* Deferred.await(reached);
      yield* TestClock.adjust("1 minute");
      onshape.heels[PLATE] = 77;
      onshape.save(PLATE);
      // Only the part's sync is slow.
      onshape.before = () => Effect.void;
      yield* together.syncRobot({ threadId });
      yield* TestClock.adjust("1 minute");
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.join(syncing);
      assert.isNull(yield* together.partLag({ threadId }));
      assert.deepEqual(yield* world.heel, { variable: "77 mm", feature: "77" });
      assert.notProperty(yield* world.status, "isOlderThanRobot");
    }),
);

scenario("G nor is one that was synced and edited while the robot was still being read", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const first = onshape.now;
    // The robot has its pieces, and waits long for the list of tabs.
    onshape.before = (path) =>
      path.endsWith(`/m/${first}/elements`)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    const syncing = yield* Effect.forkChild(together.syncRobot({ threadId }));
    yield* Deferred.await(reached);
    yield* TestClock.adjust("1 minute");
    onshape.heels[PLATE] = 77;
    onshape.save(PLATE);
    yield* world.mirror.sync({ threadId });
    yield* world.edit(95);
    yield* TestClock.adjust("1 minute");
    yield* Deferred.succeed(released, undefined);
    yield* Fiber.join(syncing);
    assert.isNull(yield* together.partLag({ threadId }));
    assert.notProperty(yield* world.status, "isOlderThanRobot");
  }),
);

// H: after a merge or a sync of the part, the robot keeps the old shape, and nobody is told.
/** The part was merged from here, and is synced as the panel does it then. */
const syncPartAfterMerge = Effect.fnUntraced(function* (world: World) {
  yield* shortenInOnshape(world);
  yield* TestClock.adjust("1 minute");
  yield* world.together.syncPart({ threadId });
});

scenario("H the robot follows a part that was merged, and reads only that one again", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    yield* syncPartAfterMerge(world);
    assert.isNull(yield* world.robotLag);
    assert.strictEqual(yield* world.robotShows, onshape.now);
    assert.notProperty(yield* world.robotStatus, "isOlderThanPart");
    const paths = onshape.calls.map(({ path }) => path);
    // The part's own sync has read its shape too, before this.
    const ofRobot = paths.slice(paths.findIndex((path) => path.startsWith("/assemblies/")));
    const shapesOf = (tab: string) => ofRobot.filter((path) => path.includes(`/e/${tab}/gltf`));
    assert.isNotEmpty(shapesOf(PLATE));
    assert.isEmpty(shapesOf(ARM));
  }),
);

scenario("H so it does when nobody but the panel looks", (world) =>
  Effect.gen(function* () {
    yield* syncPartAfterMerge(world);
    yield* world.together.robotStatus({ threadId }).pipe(
      Stream.filter((now) => (now?.ref.microversionId as string) === world.onshape.now),
      Stream.runHead,
      passTime,
    );
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario("H a robot that cannot be read stays, and says that it is older", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    const failure = new OnshapeUnavailableError({ maybeSent: false });
    onshape.fails = () => null;
    yield* shortenInOnshape(world);
    const before = yield* world.robotStatus;
    yield* TestClock.adjust("1 minute");
    onshape.fails = (path) => (path.startsWith("/assemblies/") ? failure : null);
    yield* together.syncPart({ threadId });
    assert.strictEqual(yield* world.robotLag, "not-read");
    const after = yield* world.robotStatus;
    assert.deepEqual(after?.robot, before?.robot);
    assert.strictEqual(after?.isOlderThanPart, true);
    // The part is the newer one, so nothing is said about it.
    assert.isNull(yield* together.partLag({ threadId }));
    assert.notProperty(yield* world.status, "isOlderThanRobot");
    onshape.fails = () => null;
    assert.isNull(yield* world.robotLag);
    assert.strictEqual(yield* world.robotShows, onshape.now);
  }),
);

scenario("H a failure that came late is told of both at once, and only then tried again", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    yield* TestClock.adjust("1 minute");
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    let asks = 0;
    onshape.before = (path) =>
      path.startsWith("/assemblies/") && (asks += 1) === 1
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    onshape.fails = (path) =>
      path.startsWith("/assemblies/") ? new OnshapeUnavailableError({ maybeSent: false }) : null;
    yield* together.syncPart({ threadId });
    yield* Deferred.await(reached);
    const waiting = yield* Effect.forkChild(together.lags({ threadId }));
    yield* TestClock.adjust("16 seconds");
    assert.deepEqual(yield* Fiber.join(waiting), { part: null, robot: "being-read" });
    yield* Deferred.succeed(released, undefined);
    yield* passTime(Effect.repeat(world.status, { times: 5 }));
    // Whoever only asks about the part neither takes it away nor tries again.
    assert.isNull(yield* together.partLag({ threadId }));
    assert.deepEqual(yield* together.lags({ threadId }), { part: null, robot: "not-read" });
    assert.strictEqual(asks, 1);
    onshape.fails = () => null;
    assert.deepEqual(yield* together.lags({ threadId }), { part: null, robot: null });
    assert.strictEqual(yield* world.robotShows, onshape.now);
  }),
);

scenario("H the failure is told too when only a shape from another tab can have changed", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    onshape.more = { featureType: "importDerived" };
    yield* world.open(PLATE);
    yield* world.openRobot;
    assert.isNull(yield* world.robotLag);
    yield* TestClock.adjust("1 minute");
    onshape.save(ARM);
    onshape.fails = (path) =>
      path.startsWith("/assemblies/") ? new OnshapeUnavailableError({ maybeSent: false }) : null;
    yield* together.syncPart({ threadId });
    assert.strictEqual(yield* world.robotLag, "not-read");
    assert.strictEqual((yield* world.robotStatus)?.isOlderThanPart, true);
  }),
);

scenario(
  "H a part that is synced and edited before an older robot arrives is the newer one",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      let isFirst = true;
      onshape.after = (path) => {
        if (!path.startsWith("/assemblies/") || !isFirst) return Effect.void;
        isFirst = false;
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)));
      };
      const syncing = yield* Effect.forkChild(together.syncRobot({ threadId }));
      yield* Deferred.await(reached);
      yield* TestClock.adjust("1 second");
      onshape.heels[PLATE] = 77;
      onshape.save(PLATE);
      yield* world.mirror.sync({ threadId });
      yield* world.edit(95);
      const edited = yield* world.draft;
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.join(syncing);
      assert.isNull(yield* together.partLag({ threadId }));
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.deepEqual(yield* world.draft, edited);
    }),
);

scenario("H nothing is said when only the last of many reads brings them together", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    yield* TestClock.adjust("1 minute");
    // Each of the first four reads finds something that the other one does not have yet.
    let reads = 0;
    onshape.before = (path) => {
      const isNext =
        reads % 2 === 0 ? path.startsWith("/assemblies/") : path.endsWith("/currentmicroversion");
      if (!isNext || reads === 4) return Effect.void;
      reads += 1;
      return TestClock.adjust("1 second").pipe(
        Effect.andThen(Effect.sync(() => onshape.save(PLATE))),
      );
    };
    yield* together.syncPart({ threadId });
    assert.isNull(yield* world.robotLag);
    assert.strictEqual(reads, 4);
    assert.strictEqual(yield* world.robotShows, onshape.now);
  }),
);

scenario("H the robot follows a merge that newer work kept out of the part", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    yield* world.edit(95);
    const edited = yield* world.draft;
    const { microversionId: _old, ...studio } = edited.manifest!.source;
    const merged = { ...studio, microversionId: OnshapeMicroversionId.make(onshape.now) };
    const robots = () => onshape.calls.filter(({ path }) => path.startsWith("/assemblies/"));
    // Not on this robot.
    const elsewhere = { ...merged, elementId: OnshapeElementId.make(LOOSE) };
    yield* together.followMerge({ threadId, source: elsewhere });
    yield* TestClock.adjust("1 minute");
    yield* together.followMerge({ threadId, source: merged });
    // F21: whoever waits for it to settle finds the robot read.
    yield* together.settled({ threadId }).pipe(passTime);
    assert.lengthOf(robots(), 1);
    yield* together.robotStatus({ threadId }).pipe(
      Stream.filter((now) => (now?.ref.microversionId as string) === onshape.now),
      Stream.runHead,
      passTime,
    );
    assert.lengthOf(robots(), 1);
    assert.deepEqual(yield* world.draft, edited);
    assert.strictEqual(yield* together.partLag({ threadId }), "has-work");
    // It has it by now.
    yield* together.followMerge({ threadId, source: merged });
    yield* passTime(Effect.repeat(world.status, { times: 5 }));
    assert.lengthOf(robots(), 1);
  }),
);

for (const end of ["later edit", "failed sync", "interrupted send"] as const)
  scenario(`a checked edit waiting for its mesh is not called unsent (${end})`, (world) =>
    Effect.gen(function* () {
      const { together, onshape } = world;
      yield* shortenInOnshape(world);
      yield* world.edit(88);
      const { revision, manifest } = yield* world.draft;
      const base = manifest!.source;
      const source = { ...base, microversionId: OnshapeMicroversionId.make(onshape.now) };
      const release = yield* Deferred.make<string | null>();
      const started = yield* Deferred.make<void>();
      const handoff = yield* Effect.forkChild(
        together
          .followMerge({
            threadId,
            source,
            isPartNext: true,
            checked: {
              base,
              draftRevision: revision,
              microversionId: OnshapeMicroversionId.make(id("6")),
              pendingModel: Deferred.await(release),
              unaffected: [],
              variableStudios: [],
            },
          })
          .pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
      );
      yield* Deferred.await(started);
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.strictEqual((yield* world.draft).manifest!.source.microversionId, base.microversionId);
      assert.deepEqual(yield* together.lags({ threadId }), { part: null, robot: null });
      assert.isNull(yield* together.partLag({ threadId }));
      assert.isNull(yield* together.partLag({ threadId }, "local"));
      assert.notProperty(yield* world.status, "isOlderThanRobot");
      if (end === "later edit") yield* world.edit(95);
      if (end === "interrupted send") yield* Fiber.interrupt(handoff);
      if (end === "failed sync")
        yield* Effect.flip(
          together.syncPart({
            threadId,
            expectedMicroversionId: source.microversionId,
            discardRevision: revision + 1,
          }),
        );
      assert.strictEqual(yield* together.partLag({ threadId }), "has-work");
      yield* Deferred.succeed(release, null);
    }),
  );

// The picked part and its assembly can both need the same new geometry. A shared
// download must keep the part's face lookup and give both readers the new version.
scenario("H a slow Main shape is fetched once for both views after Send", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    const { revision, manifest } = yield* world.draft;
    const source = { ...manifest!.source, microversionId: OnshapeMicroversionId.make(onshape.now) };
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.before = (path) =>
      path.endsWith(`/e/${PLATE}/gltf`)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void;
    yield* together.followMerge({ threadId, source, isPartNext: true });
    yield* Deferred.await(reached).pipe(passTime);
    // Wait until the part has the fast edges while the assembly still waits for faces.
    const joined = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "GeometryCalls.call") {
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            Deferred.doneUnsafe(joined, Effect.void);
          };
        }
        return span;
      },
    });
    const syncing = yield* Effect.forkChild(
      together.syncPart({ threadId, discardRevision: revision }).pipe(Effect.withTracer(tracer)),
    );
    yield* Deferred.await(joined).pipe(passTime);
    yield* Deferred.succeed(release, undefined);
    yield* passTime(Fiber.join(syncing));
    yield* together.settled({ threadId }).pipe(passTime);
    assert.strictEqual(yield* world.robotShows, onshape.now);
    assert.deepEqual(yield* world.heel, NEW);
    const calls = onshape.calls.filter(({ path }) => path.includes(`/m/${onshape.now}/e/${PLATE}`));
    for (const suffix of ["/gltf", "/tessellatededges", "/featurescript", `/e/${PLATE}`])
      assert.lengthOf(
        calls.filter(({ path }) => path.endsWith(suffix)),
        1,
        suffix,
      );
  }),
);

scenario(
  "H the robot is here before a merge has been read into the part, and each is read once",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      onshape.calls.length = 0;
      const { revision, manifest } = yield* world.draft;
      const { microversionId: _old, ...studio } = manifest!.source;
      const source = { ...studio, microversionId: OnshapeMicroversionId.make(onshape.now) };
      // The part's list is slow, as after a change to a large part.
      const released = yield* Deferred.make<void>();
      const isPartsList = (path: string) =>
        path.startsWith("/partstudios/") && path.includes(PLATE) && path.endsWith("/features");
      onshape.before = (path) => (isPartsList(path) ? Deferred.await(released) : Effect.void);
      yield* together.followMerge({ threadId, source, isPartNext: true });
      const syncing = yield* Effect.forkChild(
        together.syncPart({ threadId, discardRevision: revision }),
      );
      yield* together.robotStatus({ threadId }).pipe(
        Stream.filter((now) => (now?.ref.microversionId as string) === onshape.now),
        Stream.runHead,
        passTime,
      );
      assert.strictEqual((yield* world.draft).revision, revision, "the part still waits");
      yield* Deferred.succeed(released, undefined);
      yield* passTime(Fiber.join(syncing));
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(
        (yield* world.draft).manifest!.source.microversionId,
        source.microversionId,
      );
      assert.isNull(yield* world.robotLag);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        1,
      );
      assert.lengthOf(
        onshape.calls.filter(({ path }) => isPartsList(path)),
        1,
      );
    }),
);

scenario(
  "H the part is through before the robot after a merge, and the robot is still read once",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      onshape.calls.length = 0;
      const { revision, manifest } = yield* world.draft;
      const { microversionId: _old, ...studio } = manifest!.source;
      const source = { ...studio, microversionId: OnshapeMicroversionId.make(onshape.now) };
      const released = yield* Deferred.make<void>();
      onshape.before = (path) =>
        path.startsWith("/assemblies/") ? Deferred.await(released) : Effect.void;
      yield* together.followMerge({ threadId, source, isPartNext: true });
      yield* passTime(together.syncPart({ threadId, discardRevision: revision }));
      assert.strictEqual(
        (yield* world.draft).manifest!.source.microversionId,
        source.microversionId,
      );
      // Long enough for whoever finds the robot older to ask for it.
      yield* passTime(Effect.repeat(world.status, { times: 5 }));
      yield* Deferred.succeed(released, undefined);
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        1,
      );
    }),
);

/** Holds the robot's next answers, each until it is let go. They are of the document as it was when it was asked. */
const holdRobots = Effect.fnUntraced(function* ({ onshape }: World, count: number) {
  const gates = yield* Effect.all(Array.from({ length: count }, () => Deferred.make<void>()));
  let at = 0;
  onshape.after = (path) => {
    if (!path.startsWith("/assemblies/")) return Effect.void;
    const gate = gates[at++];
    return gate === undefined ? Effect.void : Deferred.await(gate);
  };
  return gates;
});
const mergedAs = Effect.fnUntraced(function* (world: World) {
  const { revision, manifest } = yield* world.draft;
  const { microversionId: _old, ...studio } = manifest!.source;
  const microversionId = OnshapeMicroversionId.make(world.onshape.now);
  return { revision, source: { ...studio, microversionId } };
});

scenario(
  "H two merges, one right after the other, are each followed by one read of the robot",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      onshape.calls.length = 0;
      const [first, second] = yield* holdRobots(world, 2);
      const one = yield* mergedAs(world);
      yield* together.followMerge({ threadId, source: one.source, isPartNext: true });
      yield* passTime(together.syncPart({ threadId, discardRevision: one.revision }));
      onshape.save(PLATE);
      const two = yield* mergedAs(world);
      yield* together.followMerge({ threadId, source: two.source, isPartNext: true });
      yield* passTime(together.syncPart({ threadId, discardRevision: two.revision }));
      yield* Deferred.succeed(first!, undefined);
      yield* passTime(Effect.repeat(world.status, { times: 5 }));
      yield* Deferred.succeed(second!, undefined);
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        2,
      );
    }),
);

scenario(
  "H a merge that is told of twice, because the part has newer work, is followed once",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      onshape.calls.length = 0;
      const [first] = yield* holdRobots(world, 1);
      const { source } = yield* mergedAs(world);
      yield* together.followMerge({ threadId, source, isPartNext: true });
      yield* together.followMerge({ threadId, source });
      yield* passTime(Effect.repeat(world.status, { times: 5 }));
      yield* Deferred.succeed(first!, undefined);
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        1,
      );
    }),
);

scenario(
  "H a part without newer work follows a merge that its sync refused, and so does the robot",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const { revision, source } = yield* mergedAs(world);
      onshape.calls.length = 0;
      yield* together.followMerge({ threadId, source, isPartNext: true });
      // It was opened again meanwhile, so this is another revision than the one that was sent.
      const refused = together.syncPart({ threadId, discardRevision: revision - 1 });
      assert.strictEqual((yield* Effect.flip(refused))._tag, "CadRequestError");
      yield* together.followMerge({ threadId, source });
      yield* together.settled({ threadId }).pipe(passTime);
      assert.strictEqual(
        (yield* world.draft).manifest!.source.microversionId,
        source.microversionId,
      );
      assert.strictEqual(yield* world.robotShows, onshape.now);
      assert.lengthOf(
        onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
        1,
      );
    }),
);

scenario("H a click on Sync that already read the merge is not followed by another read", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    onshape.calls.length = 0;
    const [first] = yield* holdRobots(world, 1);
    const { source } = yield* mergedAs(world);
    const clicked = yield* Effect.forkChild(together.syncRobot({ threadId }));
    yield* passTime(Effect.repeat(world.status, { times: 5 }));
    yield* TestClock.adjust("1 second");
    yield* together.followMerge({ threadId, source, isPartNext: true });
    yield* passTime(Effect.repeat(world.status, { times: 5 }));
    yield* Deferred.succeed(first!, undefined);
    yield* passTime(Fiber.join(clicked));
    yield* together.settled({ threadId }).pipe(passTime);
    assert.strictEqual(yield* world.robotShows, onshape.now);
    assert.lengthOf(
      onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")),
      1,
    );
  }),
);

scenario("H nothing is read when the part has not changed, or is not on the robot", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* world.open(PLATE);
    yield* world.openRobot;
    yield* TestClock.adjust("1 minute");
    onshape.save(ARM);
    onshape.calls.length = 0;
    yield* together.syncPart({ threadId });
    assert.isNull(yield* world.robotLag);
    yield* together.openPart({ threadId, url: linkTo(LOOSE) });
    assert.isNull(yield* world.robotLag);
    assert.isEmpty(onshape.calls.filter(({ path }) => path.startsWith("/assemblies/")));
  }),
);

scenario("H both agree in the end when Onshape changes while the robot is being read", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* shortenInOnshape(world);
    yield* TestClock.adjust("1 minute");
    let isFirst = true;
    onshape.before = (path) =>
      Effect.sync(() => {
        if (!path.startsWith("/assemblies/") || !isFirst) return;
        isFirst = false;
        onshape.heels[PLATE] = 77;
        onshape.save(PLATE);
      });
    yield* together.syncPart({ threadId });
    assert.isNull(yield* world.robotLag);
    assert.strictEqual(yield* world.robotShows, onshape.now);
    assert.deepEqual(yield* world.heel, { variable: "77 mm", feature: "77" });
  }),
);

scenario(
  "H two syncs of the robot during one read of the part leave none of them behind",
  (world) =>
    Effect.gen(function* () {
      const { onshape, together } = world;
      yield* shortenInOnshape(world);
      const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      let isFirst = true;
      onshape.before = (path) => {
        if (!path.includes(`/m/${onshape.now}/e/${PLATE}/features`) || !isFirst) return Effect.void;
        isFirst = false;
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)));
      };
      yield* together.syncRobot({ threadId });
      yield* Deferred.await(reached);
      yield* TestClock.adjust("1 second");
      onshape.heels[PLATE] = 77;
      onshape.save(PLATE);
      yield* together.syncRobot({ threadId });
      yield* Deferred.succeed(released, undefined);
      yield* together.partStatus({ threadId }).pipe(
        Stream.filter(
          ({ copy, syncing }) => !syncing && copy?.onshape?.source.microversionId === onshape.now,
        ),
        Stream.runHead,
        passTime,
      );
      assert.deepEqual(yield* world.heel, { variable: "77 mm", feature: "77" });
    }),
);

const SEEN = {
  on: {
    documentId: OnshapeDocumentId.make(DOCUMENT),
    workspaceId: OnshapeWorkspaceId.make(WORKSPACE),
    elementId: OnshapeElementId.make(ROBOT),
  },
  revision: 0,
};
// A read ahead can hold up the assembly, be repeated on click, or give a new version old sizes.
// Coming back can also bypass the checks for intervening edits or keep a failed answer.
const pick = (world: World, tab: string, draft: number | null) =>
  world.together.openPart({ threadId, url: linkTo(tab), onlyOver: { draft, placing: SEEN } });

// The saved mesh and features belong to the synced tab. The other chat's edits
// must stay there. A different account or a new Main must read its own answer.
scenario("a fresh assembly pick reuses only the exact synced part across chats", (world) =>
  Effect.gen(function* () {
    const { mirror, onshape } = world;
    yield* world.open(PLATE);
    yield* world.edit(220);
    const original = yield* world.draft;
    const imported = (name: string) =>
      Effect.gen(function* () {
        const next = ThreadId.make(name);
        onshape.calls.length = 0;
        yield* mirror.importPartStudio(
          { threadId: next, url: linkTo(PLATE) },
          { revision: null, picked: true, during: (replace) => replace },
        );
        const draft = yield* mirror.readDraft({ threadId: next });
        const shape = yield* world.models.shapesOf(next, draft.manifest!.source);
        return { draft, shape, asked: world.askedOf(PLATE) };
      });
    const read = yield* mirror.preparePicks();
    onshape.calls.length = 0;
    const inputs = yield* read(original.manifest!.source);
    assert.deepEqual(inputs?.features, original.baseFeatures);
    assert.deepEqual(world.askedOf(PLATE), ["variables"]);
    const prepared = yield* mirror.preparedUsers(original.manifest!.source, accountId, new Set());
    assert.isTrue(prepared.has(original.manifest!.source.elementId));
    const same = yield* imported("new chat");
    assert.isString(same.shape.shapeModelId);
    assert.strictEqual(inputs?.savedModelId, same.shape.shapeModelId);
    assert.deepEqual(same.draft.workingFeatures, original.baseFeatures);
    assert.deepEqual(same.draft.operations, []);
    assert.notInclude(same.asked, "features");
    assert.notInclude(same.asked, "gltf");
    assert.notInclude(same.asked, "variables");
    assert.deepEqual(yield* world.draft, original);
    onshape.account = OnshapeUserId.make(id("b"));
    assert.include((yield* imported("other user")).asked, "features");
    onshape.account = accountId;
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    const changed = yield* imported("new version");
    assert.include(changed.asked, "features");
    assert.deepEqual(changed.draft.workingFeatures, [decodeFeature(extrude(88))]);
  }),
);

scenario("a direct link after restart takes only the exact synced base into a new chat", (world) =>
  Effect.gen(function* () {
    const { onshape, models } = world;
    yield* world.open(PLATE);
    yield* world.edit(220);
    const original = yield* world.draft;
    const synced = yield* models.shapesOf(threadId, original.manifest!.source);
    assert.isString(synced.shapeModelId);
    const mirror = yield* world.restartMirror;
    const open = (name: string) =>
      Effect.gen(function* () {
        const next = ThreadId.make(name);
        onshape.calls.length = 0;
        yield* mirror.importPartStudio({ threadId: next, url: linkTo(PLATE), onlyIfEmpty: true });
        const draft = yield* mirror.readDraft({ threadId: next });
        const shape = yield* models.shapesOf(next, draft.manifest!.source);
        const reads = onshape.calls
          .filter(({ method }) => method === "GET")
          .map(({ path }) => path.split("/").at(-1));
        return { draft, shape, reads };
      });
    const same = yield* open("same");
    assert.deepEqual(same.reads, ["currentmicroversion"]);
    assert.strictEqual(same.shape.shapeModelId, synced.shapeModelId);
    assert.deepEqual(same.draft.workingFeatures, original.baseFeatures);
    assert.deepEqual(same.draft.operations, []);
    assert.deepEqual(yield* world.draft, original);
    onshape.account = OnshapeUserId.make(id("b"));
    assert.include((yield* open("different account")).reads, "gltf");
    onshape.account = accountId;
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    const moved = yield* open("moved");
    assert.include(moved.reads, "gltf");
    assert.notStrictEqual(moved.shape.shapeModelId, synced.shapeModelId);
    assert.deepEqual(moved.draft.workingFeatures, [decodeFeature(extrude(88))]);
  }),
);

for (const [rows, mm, value, reusable] of [
  ["matching", 24, "0.024 meter", true],
  ["different formatting", 24, "2.4e-2 meter", true],
  ["stale expression", 20, "0.024 meter", false],
  ["stale value", 24, "0.020 meter", false],
  ["wrong unit", 24, "0.024 radian", false],
] as const) {
  scenario(
    `a direct link after a checked Send opens the sent size without the next edit (${rows})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape, models } = world;
        const elementId = OnshapeElementId.make(LOOSE);
        const shared = (mm: number, value = `${mm / 1000} meter`) => ({
          variableStudioReference: { referenceElementId: elementId },
          variables: [
            {
              name: "heel",
              type: "LENGTH",
              expression: `${mm} mm`,
              value,
              description: "",
            },
          ],
        });
        onshape.tables[PLATE] = [shared(20)];
        yield* world.open(PLATE);
        yield* world.mirror.updateDraft(
          {
            threadId,
            revision: (yield* world.draft).revision,
            operations: [longer(220)],
            variableChanges: [{ elementId, name: "heel", expression: "24 mm" }],
          },
          "user",
        );
        const click = yield* world.draft;
        const { source, apiVersion, featureStatuses, syncedAt } = click.manifest!;
        onshape.heels[PLATE] = 220;
        onshape.heels[LOOSE] = 24;
        onshape.tables[PLATE] = [shared(24)];
        onshape.save(PLATE, LOOSE);
        const microversionId = OnshapeMicroversionId.make(onshape.now);
        const native = click.variableTables[1]!;
        const computed = {
          ...native,
          variables: native.variables.map((row) => ({
            ...row,
            expression: "220 mm",
            value: "0.22 meter",
          })),
        };
        onshape.calls.length = 0;
        yield* world.mirror.sync({
          threadId,
          discardRevision: click.revision,
          expectedMicroversionId: microversionId,
          sent: {
            accountId,
            apiVersion,
            plan: {
              source,
              draftRevision: click.revision,
              operations: click.operations,
              variableChanges: click.variableChanges,
            },
            workingFeatures: click.workingFeatures,
            historySince: click.placementSince ?? click.historySince,
            featureIds: {},
            merged: {
              batchId: CadBatchId.make("sent"),
              mainAt: syncedAt,
              microversionId,
              variableStudios: [{ ...click.variableStudios[0]!, variables: shared(24).variables }],
              tabs: [
                {
                  elementId: source.elementId,
                  features: click.workingFeatures,
                  featureStatuses,
                  serializationVersion: "1.2.26",
                  libraryVersion: 3149,
                  variableTables: [shared(mm, value), computed],
                },
              ],
            },
          },
        });
        yield* world.status.pipe(passTime);
        assert.notInclude(world.askedOf(PLATE), "features");
        yield* world.edit(230);
        const original = yield* world.draft;
        const synced = yield* models.shapesOf(threadId, original.manifest!.source);
        assert.isString(synced.shapeModelId);
        const mirror = yield* world.restartMirror;
        const next = ThreadId.make("after send");
        onshape.calls.length = 0;
        yield* mirror.importPartStudio({ threadId: next, url: linkTo(PLATE), onlyIfEmpty: true });
        const draft = yield* mirror.readDraft({ threadId: next });
        assert.deepEqual(draft.workingFeatures, click.workingFeatures);
        assert.deepEqual(draft.operations, []);
        assert.deepEqual(draft.variableTables, [
          reusable ? shared(mm, value) : shared(24),
          computed,
        ]);
        const shape = yield* models.shapesOf(next, draft.manifest!.source);
        assert.strictEqual(shape.shapeModelId, synced.shapeModelId);
        assert.deepEqual(yield* world.draft, original);
        if (!reusable) {
          const reads = world.askedOf(PLATE);
          assert.include(reads, "variables");
          assert.notInclude(reads, "gltf");
        } else
          assert.deepEqual(
            onshape.calls
              .filter(({ method }) => method === "GET")
              .map(({ path }) => path.split("/").at(-1)),
            ["currentmicroversion"],
          );
      }),
  );
}

scenario(
  "a link during a size Send without a checked model waits for the new Main shape",
  (world) =>
    Effect.gen(function* () {
      const { onshape, mirror, models } = world;
      const elementId = OnshapeElementId.make(LOOSE);
      onshape.tables[PLATE] = [
        { variableStudioReference: { referenceElementId: elementId }, variables: [] },
      ];
      yield* world.open(PLATE);
      yield* mirror.updateDraft(
        {
          threadId,
          revision: (yield* world.draft).revision,
          operations: [],
          variableChanges: [{ elementId, name: "heel", expression: "24 mm" }],
        },
        "user",
      );
      const click = yield* world.draft;
      const { source, apiVersion } = click.manifest!;
      const before = yield* models.shapesOf(threadId, source);
      // Only the shared row and the resulting geometry change. The list stays identical.
      onshape.more = extrude(110);
      onshape.heels[LOOSE] = 24;
      onshape.heels[PLATE] = 132;
      onshape.save(LOOSE, PLATE);
      const microversionId = OnshapeMicroversionId.make(onshape.now);
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      onshape.before = (path) =>
        path.endsWith("/gltf")
          ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void;
      onshape.calls.length = 0;
      const sync = yield* Effect.forkChild(
        mirror.sync({
          threadId,
          discardRevision: click.revision,
          expectedMicroversionId: microversionId,
          sent: {
            accountId,
            apiVersion,
            plan: {
              source,
              draftRevision: click.revision,
              operations: [],
              variableChanges: click.variableChanges,
            },
            workingFeatures: click.workingFeatures,
            historySince: click.placementSince ?? click.historySince,
            featureIds: {},
          },
        }),
      );
      yield* Deferred.await(held).pipe(passTime);
      yield* world.edit(230);
      onshape.after = (path) =>
        path.endsWith("/features")
          ? Deferred.succeed(reading, undefined).pipe(Effect.asVoid)
          : Effect.void;
      const next = ThreadId.make("during refresh");
      const open = yield* Effect.forkChild(
        mirror.importPartStudio({ threadId: next, url: linkTo(PLATE) }),
      );
      yield* Deferred.await(reading).pipe(passTime);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(sync).pipe(passTime);
      yield* Fiber.join(open).pipe(passTime);
      const draft = yield* mirror.readDraft({ threadId: next });
      assert.strictEqual(draft.manifest!.source.microversionId, microversionId);
      assert.deepEqual(draft.workingFeatures, click.baseFeatures);
      assert.strictEqual(draft.variableStudios[0]!.variables[0]!.expression, "24 mm");
      assert.deepEqual(draft.variableChanges, []);
      assert.strictEqual((yield* world.heel).feature, "230");
      const shape = yield* models.shapesOf(next, draft.manifest!.source);
      assert.isString(shape.shapeModelId);
      assert.notStrictEqual(shape.shapeModelId, before.shapeModelId);
      for (const { path } of onshape.calls.filter(({ path }) => path.endsWith("/gltf")))
        assert.include(path, `/m/${microversionId}/`);
      onshape.calls.length = 0;
      const later = ThreadId.make("after refresh");
      yield* mirror.importPartStudio({ threadId: later, url: linkTo(PLATE) });
      assert.strictEqual(
        (yield* models.shapesOf(later, draft.manifest!.source)).shapeModelId,
        shape.shapeModelId,
      );
      assert.notInclude(world.askedOf(PLATE), "gltf");
    }),
);

// A startup with the exact editable table can identify its user before
// the engine finishes. The guarded pick must still check Main.
scenario("an early shared size edit uses only the saved tab and a version check", (world) =>
  Effect.gen(function* () {
    const { mirror, onshape } = world;
    const table = OnshapeElementId.make(LOOSE);
    onshape.tables[PLATE] = [
      { variableStudioReference: { referenceElementId: table }, variables: [] },
    ];
    yield* world.open(PLATE);
    yield* world.edit(220);
    const base = yield* world.draft;
    const source = base.manifest!.source;
    const tables = new Set([table]);
    const next = ThreadId.make("fresh");
    const pickAt = (threadId: ThreadId) =>
      mirror.importPartStudio(
        { threadId, url: linkTo(PLATE) },
        {
          revision: null,
          picked: true,
          expectedMicroversionId: source.microversionId,
          during: (replace) => replace,
        },
      );
    onshape.calls.length = 0;
    const startup = yield* mirror.preparePicks(accountId);
    yield* startup(source);
    const users = yield* mirror.preparedUsers(source, accountId, tables);
    assert.isTrue(users.has(source.elementId));
    const other = OnshapeUserId.make(id("b"));
    assert.isEmpty([...(yield* mirror.preparedUsers(source, other, tables))]);
    const open = yield* mirror.preparePicks();
    yield* open(source);
    yield* pickAt(next);
    const revision = (yield* mirror.readDraft({ threadId: next })).revision;
    const variableChanges = [{ elementId: table, name: "heel", expression: "24 mm" }];
    yield* mirror.updateDraft(
      { threadId: next, revision, operations: [], variableChanges },
      "agent",
    );
    assert.deepEqual(
      (yield* mirror.readDraft({ threadId: next })).variableChanges,
      variableChanges,
    );
    assert.deepEqual(yield* world.draft, base);
    assert.deepEqual(
      onshape.calls
        .filter(({ method }) => method === "GET")
        .map(({ path }) => path.split("/").at(-1)),
      ["currentmicroversion"],
    );
    onshape.save(LOOSE);
    const moved = { ...source, microversionId: OnshapeMicroversionId.make(onshape.now) };
    assert.isEmpty([...(yield* mirror.preparedUsers(moved, accountId, tables))]);
    assert.deepInclude(yield* Effect.flip(pickAt(ThreadId.make("stale"))), {
      reason: "main-keeps-changing",
    });
  }),
);

scenario("a cached face-only model gains its body answers once after opening", (world) =>
  Effect.gen(function* () {
    const { onshape, models, fs } = world;
    onshape.makers = { FEATURE: ["PARTF1"] };
    yield* world.open(PLATE);
    const { source } = (yield* world.draft).manifest!;
    const first = yield* models.shapesOf(threadId, source);
    const header = (path: string) =>
      readModelHeader(path).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    const before = yield* header(first.onshapePath!);
    assert.isUndefined(before.bodyQueries);
    assert.include(JSON.stringify(before.parts), "FEATURE");
    assert.isTrue((yield* world.status.pipe(passTime))?.faceMakersKnown);
    onshape.calls.length = 0;
    const asked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.makers = { ":solids": ["PART"], ":body:FEATURE": ["PART"] };
    onshape.before = (path) =>
      path.endsWith("/featurescript")
        ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void;
    const mirror = yield* world.restartMirror;
    const open = (id: ThreadId) => mirror.importPartStudio({ threadId: id, url: linkTo(PLATE) });
    const left = ThreadId.make("left");
    const right = ThreadId.make("right");
    yield* open(left);
    yield* Deferred.await(asked);
    yield* open(right);
    for (const id of [left, right])
      assert.strictEqual((yield* models.shapesOf(id, source)).shapeModelId, first.shapeModelId);
    yield* Deferred.succeed(release, undefined);
    const repaired = (service: typeof mirror, id: ThreadId) =>
      service.status({ threadId: id }).pipe(
        Stream.filter(
          ({ copy }) => !!copy?.shapeModelId && copy.shapeModelId !== first.shapeModelId,
        ),
        Stream.runHead,
        passTime,
      );
    for (const id of [left, right]) {
      yield* repaired(mirror, id);
      const after = yield* header((yield* models.shapesOf(id, source)).onshapePath!);
      assert.deepEqual(after, {
        ...before,
        bodyQueries: { solids: ["PART"], createdBy: { FEATURE: ["PART"] } },
      });
    }
    const again = yield* world.restartMirror;
    const last = ThreadId.make("last");
    yield* again.importPartStudio({ threadId: last, url: linkTo(PLATE) });
    yield* repaired(again, last);
    const requests = onshape.calls.filter(({ path }) => path.endsWith("/featurescript"));
    assert.lengthOf(requests, 1);
    assert.include(requests[0]!.path, "/m/" + source.microversionId + "/");
    assert.include(JSON.stringify(requests), "EntityType.BODY");
    assert.notInclude(JSON.stringify(requests), "EntityType.FACE");
    assert.deepEqual(world.askedOf(PLATE), ["featurescript"]);
  }),
);

scenario("a large feature list asks for bodies only after the mesh is saved", (world) =>
  Effect.gen(function* () {
    const { onshape, models } = world;
    onshape.extra = Array.from({ length: 256 }, (_, n) => extrude(20, { featureId: "E" + n }));
    onshape.makers = { FEATURE: ["PARTF1"] };
    const asked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    onshape.before = (path) => {
      if (
        !path.endsWith("/featurescript") ||
        !JSON.stringify(onshape.calls.at(-1)).includes("EntityType.BODY")
      )
        return Effect.void;
      onshape.makers = { ":solids": ["PART"], ":body:E255": ["PART"] };
      return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(release)));
    };
    yield* world.open(PLATE);
    const { source } = (yield* world.draft).manifest!;
    const first = yield* models.shapesOf(threadId, source);
    assert.isString(first.shapeModelId);
    yield* Deferred.await(asked);
    yield* Deferred.succeed(release, undefined);
    yield* world.mirror.status({ threadId }).pipe(
      Stream.filter(({ copy }) => !!copy?.shapeModelId && copy.shapeModelId !== first.shapeModelId),
      Stream.runHead,
      passTime,
    );
    const file = (yield* models.shapesOf(threadId, source)).onshapePath!;
    const after = yield* readModelHeader(file).pipe(
      Effect.provideService(FileSystem.FileSystem, world.fs),
    );
    assert.deepEqual(after.bodyQueries, { solids: ["PART"], createdBy: { E255: ["PART"] } });
    const calls = onshape.calls.filter(({ path }) => path.endsWith("/featurescript"));
    assert.lengthOf(calls, 2);
    assert.notInclude(JSON.stringify(calls[0]), "EntityType.BODY");
    assert.notInclude(JSON.stringify(calls[1]), "EntityType.FACE");
  }),
);

scenario("an older profile learns the table on open and remembers it after restart", (world) =>
  Effect.gen(function* () {
    const table = OnshapeElementId.make(LOOSE);
    const tables = new Set([table]);
    world.onshape.tables[PLATE] = [
      { variableStudioReference: { referenceElementId: table }, variables: [] },
    ];
    yield* world.open(PLATE);
    const base = yield* world.draft;
    const source = base.manifest!.source;
    // An older profile has the same copy but no record of the original response.
    yield* world.fs.remove(world.config.stateDir + "/cad/table-checks", {
      recursive: true,
      force: true,
    });
    const first = yield* world.restartMirror;
    world.onshape.calls.length = 0;
    yield* (yield* first.preparePicks(accountId))(source);
    assert.isEmpty([...(yield* first.preparedUsers(source, accountId, tables))]);
    assert.isEmpty(world.onshape.calls);
    yield* (yield* first.preparePicks())(source);
    assert.deepEqual(world.askedOf(PLATE), ["variables"]);
    const second = yield* world.restartMirror;
    yield* (yield* second.preparePicks(accountId))(source);
    yield* (yield* second.preparePicks())(source);
    assert.isTrue((yield* second.preparedUsers(source, accountId, tables)).has(source.elementId));
    assert.isEmpty(world.onshape.calls);
    assert.deepEqual(yield* world.draft, base);
  }),
);

for (const problem of ["anonymous table", "malformed row"]) {
  scenario(`a saved ${problem} cannot choose a tab for a shared size`, (world) =>
    Effect.gen(function* () {
      const table = OnshapeElementId.make(LOOSE);
      const tables = new Set([table]);
      world.onshape.tables[PLATE] = [
        {
          variableStudioReference: { referenceElementId: table },
          variables: problem === "malformed row" ? [null] : [],
        },
        ...(problem === "anonymous table"
          ? [{ variableStudioReference: null, variables: [] }]
          : []),
      ];
      yield* world.open(PLATE);
      const source = (yield* world.draft).manifest!.source;
      yield* (yield* world.mirror.preparePicks())(source);
      const second = yield* world.restartMirror;
      yield* (yield* second.preparePicks(accountId))(source);
      assert.isEmpty([...(yield* second.preparedUsers(source, accountId, tables))]);
    }),
  );
}

for (const changed of ["tab", "version"]) {
  scenario(
    `an identical stored list cannot borrow a table check from another ${changed}`,
    (world) =>
      Effect.gen(function* () {
        const table = OnshapeElementId.make(LOOSE);
        const variableStudioReference = { referenceElementId: table };
        const { onshape } = world;
        onshape.tables[PLATE] = [{ variableStudioReference, variables: [] }];
        yield* world.open(PLATE);
        const tab = changed === "tab" ? ARM : PLATE;
        if (changed === "version") onshape.save(PLATE);
        onshape.heels[tab] = onshape.heels[PLATE]!;
        onshape.tables[tab] = [{ variableStudioReference, variables: [null] }];
        const other = ThreadId.make("other");
        yield* world.mirror.importPartStudio({ threadId: other, url: linkTo(tab) });
        const draft = yield* world.mirror.readDraft({ threadId: other });
        assert.deepEqual(draft.variableTables, (yield* world.draft).variableTables);
        const source = draft.manifest!.source;
        const second = yield* world.restartMirror;
        yield* (yield* second.preparePicks(accountId))(source);
        assert.isEmpty([...(yield* second.preparedUsers(source, accountId, new Set([table])))]);
      }),
  );
}

// Missing ids on just one reference are filled from the old base for the
// existing draft. They are not an Onshape answer for any other chat.
scenario("a fresh pick cannot inherit ids recovered during Sync", (world) =>
  Effect.gen(function* () {
    const { mirror, onshape } = world;
    const picks = (ids: string[]) => ({
      queries: [{ deterministicIds: ids }, { deterministicIds: ["present"] }],
    });
    onshape.more = picks(["old"]);
    yield* world.open(PLATE);
    onshape.more = picks([]);
    onshape.save(PLATE);
    yield* mirror.sync({ threadId });
    assert.deepEqual((yield* world.draft).baseFeatures[0]!.queries, picks(["old"]).queries);
    const next = ThreadId.make("fresh pick");
    onshape.calls.length = 0;
    yield* mirror.importPartStudio(
      { threadId: next, url: linkTo(PLATE) },
      { revision: null, picked: true, during: (replace) => replace },
    );
    assert.include(world.askedOf(PLATE), "features");
    const fresh = yield* mirror.readDraft({ threadId: next });
    assert.deepEqual(fresh.workingFeatures[0]!.queries, picks([]).queries);
  }),
);

for (const moved of [false, true]) {
  scenario(
    `a direct link after recovered ids rechecks the list and keeps only the current shape (moved=${moved})`,
    (world) =>
      Effect.gen(function* () {
        const { onshape, models } = world;
        const picks = (ids: string[]) => ({
          queries: [{ deterministicIds: ids }, { deterministicIds: ["present"] }],
        });
        onshape.more = picks(["old"]);
        yield* world.open(PLATE);
        onshape.more = picks([]);
        onshape.save(PLATE);
        yield* world.mirror.sync({ threadId });
        const original = yield* world.draft;
        assert.deepEqual(original.baseFeatures[0]!.queries, picks(["old"]).queries);
        const synced = yield* models.shapesOf(threadId, original.manifest!.source);
        assert.isString(synced.shapeModelId);
        if (moved)
          onshape.after = (path) =>
            Effect.sync(() => {
              if (!path.endsWith("/variables")) return;
              onshape.after = () => Effect.void;
              onshape.heels[PLATE] = 88;
              onshape.save(PLATE);
            });
        const mirror = yield* world.restartMirror;
        const next = ThreadId.make("new link");
        onshape.calls.length = 0;
        yield* mirror.importPartStudio({ threadId: next, url: linkTo(PLATE), onlyIfEmpty: true });
        const draft = yield* mirror.readDraft({ threadId: next });
        assert.strictEqual(draft.manifest!.source.microversionId, onshape.now);
        assert.deepEqual(draft.workingFeatures, [
          decodeFeature(extrude(moved ? 88 : 110, picks([]))),
        ]);
        const shape = yield* models.shapesOf(next, draft.manifest!.source);
        assert.isString(shape.shapeModelId);
        assert.strictEqual(shape.shapeModelId === synced.shapeModelId, !moved);
        const reads = world.askedOf(PLATE);
        assert.include(reads, "features");
        assert.strictEqual(reads.filter((name) => name === "gltf").length, moved ? 1 : 0);
      }),
  );
}

scenario("a direct link replaces missing sketch text without downloading the model", (world) =>
  Effect.gen(function* () {
    const { mirror, onshape } = world;
    onshape.more = {
      constraints: [{ entityId: "one", parameters: [{ parameterId: "edge", queries: [{}] }] }],
    };
    yield* world.open(PLATE);
    const file = yield* mirror.sketchText({ threadId });
    yield* world.fs.writeFileString(file!, "");
    const restarted = yield* world.restartMirror;
    const release = yield* Deferred.make<void>();
    onshape.before = (path) =>
      path.endsWith("/featurescriptrepresentation") ? Deferred.await(release) : Effect.void;
    onshape.calls.length = 0;
    const chats = [ThreadId.make("no sketch"), ThreadId.make("also needs sketch")];
    for (const threadId of chats)
      yield* restarted.importPartStudio({ threadId, url: linkTo(PLATE) });
    yield* Deferred.succeed(release, undefined);
    for (const threadId of chats) {
      const text = yield* restarted.sketchText({ threadId });
      assert.strictEqual(yield* world.fs.readFileString(text!), "[]");
    }
    const reads = world.askedOf(PLATE);
    assert.lengthOf(
      reads.filter((name) => name === "featurescriptrepresentation"),
      1,
    );
    assert.notInclude(reads, "gltf");
    assert.notInclude(reads, "features");
  }),
);

scenario("a pick skips a truncated sketch file for another complete copy", (world) =>
  Effect.gen(function* () {
    const { mirror, onshape } = world;
    onshape.more = {
      constraints: [{ entityId: "one", parameters: [{ parameterId: "edge", queries: [{}] }] }],
    };
    yield* world.open(PLATE);
    const second = ThreadId.make("second");
    yield* mirror.importPartStudio({ threadId: second, url: linkTo(PLATE) });
    const source = (yield* world.draft).manifest!.source;
    const [first, other] = yield* world.models.syncedCopies(source);
    const broken = yield* mirror.sketchText({ threadId: first!.syncedThreadId });
    const complete = yield* mirror.sketchText({ threadId: other!.syncedThreadId });
    assert.isString(complete);
    yield* world.fs.writeFileString(broken!, "");
    onshape.calls.length = 0;
    const read = yield* mirror.preparePicks();
    const pick = yield* read(source);
    assert.deepEqual(pick?.text, new TextEncoder().encode("[]"));
    assert.deepEqual(world.askedOf(PLATE), ["variables"]);
    const next = ThreadId.make("link with complete donor");
    yield* mirror.importPartStudio({ threadId: next, url: linkTo(PLATE) });
    const text = yield* mirror.sketchText({ threadId: next });
    assert.strictEqual(yield* world.fs.readFileString(text!), "[]");
    assert.notInclude(world.askedOf(PLATE), "featurescriptrepresentation");
  }),
);

scenario("startup warms only the saved base and a pick on another tab stops it", (world) =>
  Effect.gen(function* () {
    yield* world.open(PLATE);
    yield* world.edit(220);
    yield* world.assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* world.robotStatus;
    const started = yield* Deferred.make<string>();
    const stopped = yield* Deferred.make<void>();
    world.hooks.prepare = (tab) =>
      Deferred.succeed(started, tab).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    world.onshape.calls.length = 0;
    yield* world.together.preload({});
    assert.strictEqual(yield* Deferred.await(started), PLATE);
    assert.lengthOf(world.onshape.calls, 1);
    assert.isTrue(world.onshape.calls[0]!.path.endsWith("/currentmicroversion"));
    yield* world.together.openPart({ threadId: ThreadId.make("fresh"), url: linkTo(ARM) });
    yield* Deferred.await(stopped);
    assert.strictEqual((yield* world.heel).feature, "220");
  }),
);

scenario("startup finds the next saved tab when the largest has no saved list", (world) =>
  Effect.gen(function* () {
    yield* world.open(ARM);
    yield* world.assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* world.robotStatus;
    const started = yield* Deferred.make<string>();
    world.hooks.prepare = (tab) => Effect.asVoid(Deferred.succeed(started, tab));
    world.onshape.calls.length = 0;
    yield* world.together.preload({});
    assert.strictEqual(yield* Deferred.await(started), ARM);
    assert.lengthOf(world.onshape.calls, 1);
  }),
);

scenario("a slower earlier opening cannot take preparation back from a newer chat", (world) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const preparing = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    world.onshape.before = (path) =>
      path.startsWith("/assemblies/")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void;
    const first = yield* Effect.forkChild(world.openRobot);
    yield* Deferred.await(reached);
    world.onshape.before = () => Effect.void;
    world.hooks.prepare = () =>
      Deferred.succeed(preparing, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    yield* world.together.openRobot({ threadId: ThreadId.make("later"), url: linkTo(ROBOT) });
    yield* Deferred.await(preparing);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* TestClock.adjust("1 minute");
    assert.isFalse(yield* Deferred.isDone(stopped));
  }),
);

scenario("startup never fills missing inputs from Onshape", (world) =>
  Effect.gen(function* () {
    yield* world.assemblies.open({ threadId, url: linkTo(ROBOT) });
    yield* world.robotStatus;
    const started: string[] = [];
    world.hooks.prepare = (tab) =>
      Effect.sync(() => {
        started.push(tab);
      });
    world.onshape.calls.length = 0;
    yield* world.together.preload({});
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(started, []);
    assert.lengthOf(world.onshape.calls, 1);
  }),
);

scenario("starts a direct link's replay during download without delaying opening", (world) =>
  Effect.gen(function* () {
    const mesh = yield* Deferred.make<void>();
    const started = yield* Deferred.make<string>();
    const stopped = yield* Deferred.make<void>();
    world.onshape.before = (path) => (path.endsWith("/gltf") ? Deferred.await(mesh) : Effect.void);
    world.hooks.prepare = (tab) =>
      Deferred.succeed(started, tab).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(stopped, undefined)),
      );
    const opening = yield* Effect.forkChild(world.open(PLATE));
    assert.strictEqual(
      yield* passTime(Deferred.await(started).pipe(Effect.timeout("10 seconds"))),
      PLATE,
    );
    yield* Deferred.succeed(mesh, undefined);
    yield* Fiber.join(opening);
    assert.isFalse(yield* Deferred.isDone(stopped));
    assert.strictEqual((yield* world.draft).manifest!.source.elementId, PLATE);
  }),
);

scenario("prepares the list while the assembly still waits for its first shape", (world) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<string>();
    world.onshape.before = (path) =>
      path.endsWith("/gltf") ? Deferred.await(release) : Effect.void;
    world.hooks.prepare = (tab) => Effect.asVoid(Deferred.succeed(started, tab));
    const opening = yield* Effect.forkChild(world.openRobot);
    assert.strictEqual(yield* Deferred.await(started), PLATE);
    assert.isNull(yield* world.status);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(opening);
  }),
);

// Opening must not wait for a build, prepare two tabs at once, or install a draft.
// A pick must cut short a different tab, join the same read, and recover from a failed one.
scenario(
  "opening alone prepares the assembly in order and a pick reuses the pinned list",
  (world) =>
    Effect.gen(function* () {
      const started: string[] = [];
      const first = yield* Deferred.make<void>();
      const next = yield* Deferred.make<void>();
      const both = yield* Deferred.make<void>();
      world.hooks.prepare = (tab) =>
        Effect.gen(function* () {
          started.push(tab);
          if (tab === PLATE) {
            yield* Deferred.succeed(first, undefined);
            yield* Deferred.await(next);
          } else yield* Deferred.succeed(both, undefined);
        });
      yield* world.openRobot;
      yield* Deferred.await(first);
      assert.isNull(yield* world.status);
      assert.deepEqual(started, [PLATE]);
      assert.isFalse(world.onshape.calls.some(({ path }) => path.endsWith(`/e/${ARM}/features`)));
      yield* Deferred.succeed(next, undefined);
      yield* world.message;
      yield* Deferred.await(both);
      assert.deepEqual(started, [PLATE, ARM]);
      yield* pick(world, PLATE, null);
      assert.deepEqual(yield* world.heel, OLD);
      assert.lengthOf(
        world.askedOf(PLATE).filter((read) => read === "features"),
        1,
      );
    }),
);

// Low allowance on any read must stop guesses for later openings too, without
// blocking the real pick. An unchanged reopening must spend no second feature read.
scenario(
  "reopening reuses the largest tab and a low allowance stops speculation for the session",
  (world) =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<void>();
      const second = yield* Deferred.make<void>();
      world.hooks.prepare = () => Effect.asVoid(Deferred.succeed(first, undefined));
      yield* world.openRobot;
      yield* Deferred.await(first);
      world.hooks.prepare = () => Effect.asVoid(Deferred.succeed(second, undefined));
      yield* world.openRobot;
      yield* Deferred.await(second);
      assert.lengthOf(
        world.askedOf(PLATE).filter((read) => read === "features"),
        1,
      );
      world.onshape.remaining = "2";
      world.onshape.save(PLATE, ROBOT);
      yield* world.openRobot;
      world.onshape.remaining = "99";
      yield* world.message;
      yield* world.openRobot;
      yield* world.message;
      assert.notInclude(world.askedOf(PLATE), "features");
      yield* pick(world, PLATE, null);
      assert.deepEqual(yield* world.heel, OLD);
      assert.include(world.askedOf(PLATE), "features");
    }),
);

// The revision of a whole assembly can stay the same across another open.
scenario("a second opening stops the previous queue even at the same revision", (world) =>
  Effect.gen(function* () {
    const running = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    world.hooks.prepare = () =>
      Deferred.succeed(running, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    yield* world.openRobot;
    yield* Deferred.await(running);
    const before = yield* world.robotStatus;
    world.hooks.prepare = () => Effect.void;
    yield* world.openRobot;
    assert.isNotNull(before);
    assert.strictEqual((yield* world.robotStatus)?.revision, before!.revision);
    yield* Deferred.await(stopped);
  }),
);

scenario("a requested tab interrupts preparation of another before its turn", (world) =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<void>();
    const resumed = yield* Deferred.make<void>();
    const events: string[] = [];
    world.hooks.prepare = (tab) =>
      Effect.gen(function* () {
        events.push(tab);
        if (tab === PLATE && events.length === 1) {
          yield* Deferred.succeed(first, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                events.push("stopped");
              }),
            ),
          );
        } else if (tab === PLATE) yield* Deferred.succeed(resumed, undefined);
      });
    yield* world.openRobot;
    yield* Deferred.await(first);
    yield* pick(world, ARM, null);
    yield* Deferred.await(resumed);
    assert.deepEqual(events, [PLATE, "stopped", ARM, PLATE]);
    assert.lengthOf(
      world.askedOf(ARM).filter((read) => read === "features"),
      1,
    );
  }),
);

scenario("a failed early feature read leaves the pick free to try again", (world) =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    world.onshape.fails = (path) =>
      path.endsWith(`/e/${PLATE}/features`)
        ? new OnshapeUnavailableError({ maybeSent: true })
        : null;
    world.hooks.prepare = () => Effect.asVoid(Deferred.succeed(failed, undefined));
    yield* world.openRobot;
    yield* world.message;
    yield* Deferred.await(failed);
    world.onshape.fails = () => null;
    yield* pick(world, PLATE, null);
    assert.deepEqual(yield* world.heel, OLD);
    assert.lengthOf(
      world.askedOf(PLATE).filter((read) => read === "features"),
      2,
    );
  }),
);

scenario(
  "a pick joins the variables already being read, while the features come separately",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      const [asked, release, features] = [
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
        yield* Deferred.make<void>(),
      ];
      onshape.before = (path) => {
        if (path.endsWith(`/e/${PLATE}/variables`))
          return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(release)));
        if (path.endsWith(`/e/${PLATE}/features`))
          return Effect.asVoid(Deferred.succeed(features, undefined));
        return Effect.void;
      };
      yield* world.openRobot;
      yield* Deferred.await(asked);
      const opening = yield* Effect.forkChild(pick(world, PLATE, null));
      yield* Deferred.await(features);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(opening);
      assert.deepEqual(yield* world.heel, OLD);
      assert.lengthOf(
        world.askedOf(PLATE).filter((what) => what === "variables"),
        1,
      );
    }),
);

scenario(
  "a second pick checks main but reads no sizes twice, including after another tab changed",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.openRobot;
      yield* pick(world, PLATE, null);
      const back = Effect.gen(function* () {
        yield* pick(world, ARM, (yield* world.draft).revision);
        onshape.calls.length = 0;
        yield* pick(world, PLATE, (yield* world.draft).revision);
        assert.isTrue(onshape.calls.some(({ path }) => path.endsWith("/currentmicroversion")));
        assert.deepEqual(yield* world.heel, OLD);
        return world.askedOf(PLATE);
      });
      const same = yield* back;
      assert.notInclude(same, "variables");
      assert.notInclude(same, "features");
      onshape.save(LOOSE);
      const moved = yield* back;
      assert.notInclude(moved, "variables");
      assert.include(moved, "features");
      yield* pick(world, ARM, (yield* world.draft).revision);
      onshape.heels[PLATE] = 88;
      onshape.save(PLATE);
      yield* pick(world, PLATE, (yield* world.draft).revision);
      assert.deepEqual(yield* world.heel, NEW);
      yield* world.edit(95);
      const draft = yield* world.draft;
      yield* pick(world, ARM, draft.revision);
      onshape.calls.length = 0;
      yield* pick(world, PLATE, (yield* world.draft).revision);
      assert.deepEqual((yield* world.draft).workingFeatures, draft.workingFeatures);
      assert.notInclude(world.askedOf(PLATE), "features");
    }),
);

// A chat edit can mistake the version it inspected for a fresh check, take the cached plate
// after it changed in Onshape and replace the selected arm with that stale copy.
scenario("a named edit cannot reopen a cached part after main moved", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* world.openRobot;
    yield* pick(world, PLATE, null);
    const inspected = OnshapeMicroversionId.make(onshape.now);
    yield* pick(world, ARM, (yield* world.draft).revision);
    const arm = yield* world.draft;
    onshape.heels[PLATE] = 88;
    onshape.save(PLATE);
    const reopen = together.openPart(
      { threadId, url: linkTo(PLATE), onlyOver: { draft: arm.revision, placing: SEEN } },
      undefined,
      inspected,
    );
    assert.deepInclude(yield* Effect.flip(reopen), { reason: "main-keeps-changing" });
    assert.deepEqual(yield* world.draft, arm);
  }),
);

// A retained tab may match the inspection while main no longer does, or vice versa.
// Neither refusal may replace the selected arm. A normal click still opens the local edit offline.
scenario("only a named pick checks a retained tab against both main and the inspection", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    yield* world.openRobot;
    yield* pick(world, PLATE, null);
    yield* world.edit(95);
    const plate = yield* world.draft;
    const inspected = OnshapeMicroversionId.make(onshape.now);
    yield* pick(world, ARM, plate.revision);
    const arm = yield* world.draft;
    onshape.save(PLATE);
    for (const version of [inspected, OnshapeMicroversionId.make(onshape.now)]) {
      const reopen = together.openPart(
        { threadId, url: linkTo(PLATE), onlyOver: { draft: arm.revision, placing: SEEN } },
        undefined,
        version,
      );
      assert.deepInclude(yield* Effect.flip(reopen), { reason: "main-keeps-changing" });
      assert.deepEqual(yield* world.draft, arm);
    }
    onshape.calls.length = 0;
    yield* pick(world, PLATE, arm.revision);
    assert.isFalse(onshape.calls.some(({ path }) => path.endsWith("/currentmicroversion")));
    assert.deepEqual((yield* world.draft).workingFeatures, plate.workingFeatures);
  }),
);

scenario("a second pick refreshes a derived part when only its source tab changed", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    onshape.more = { featureType: "importDerived" };
    yield* world.openRobot;
    yield* pick(world, PLATE, null);
    yield* pick(world, ARM, (yield* world.draft).revision);
    onshape.heels[PLATE] = 88;
    onshape.save(LOOSE);
    onshape.calls.length = 0;
    yield* pick(world, PLATE, (yield* world.draft).revision);
    assert.include(world.askedOf(PLATE), "variables");
    assert.deepEqual(yield* world.heel, NEW);
  }),
);

scenario(
  "a pick follows main when it changes during the read and discards both old answers",
  (world) =>
    Effect.gen(function* () {
      const { onshape } = world;
      yield* world.openRobot;
      // Main moves after the version at the click, before the variables are confirmed.
      let checks = 0;
      onshape.before = (path) =>
        Effect.sync(() => {
          if (path.endsWith("/currentmicroversion") && ++checks === 2) {
            onshape.heels[PLATE] = 88;
            onshape.save(PLATE);
          }
        });
      yield* pick(world, PLATE, null);
      assert.deepEqual(yield* world.heel, NEW);
      assert.strictEqual(
        (yield* world.draft).manifest?.source.microversionId as string,
        onshape.now,
      );
    }),
);

// The other E's are of the panel. E2: a part that was only clicked takes the place of one with work, or of another one.
scenario("E2 a part that was only clicked takes no place that nobody has seen", (world) =>
  Effect.gen(function* () {
    const { onshape, together } = world;
    const click = (tab: string, draft: number | null) =>
      together.openPart({ threadId, url: linkTo(tab), onlyOver: { draft, placing: SEEN } });
    const isOpen = Effect.map(world.draft, ({ manifest }) => manifest?.source.elementId as string);
    // The sizes do not wait for the shape.
    const released = yield* Deferred.make<void>();
    onshape.before = (path) => (path.endsWith("/gltf") ? Deferred.await(released) : Effect.void);
    yield* click(PLATE, null);
    assert.deepEqual(yield* world.heel, OLD);
    yield* Deferred.succeed(released, undefined);

    const { revision } = yield* world.draft;
    for (const seen of [null, revision - 1])
      assert.deepInclude(yield* Effect.flip(click(ARM, seen)), { reason: "draft-changed" });
    assert.strictEqual(yield* isOpen, PLATE);
    yield* world.edit(95);
    const edited = yield* world.draft;
    yield* click(ARM, edited.revision);
    const arm = yield* world.draft;
    assert.strictEqual(yield* isOpen, ARM);
    yield* click(PLATE, arm.revision);
    assert.deepEqual((yield* world.draft).workingFeatures, edited.workingFeatures);
    assert.isTrue((yield* world.draft).documentHistory?.undo);
  }),
);

scenario("E2 a part without work makes room for the next one that is clicked", (world) =>
  Effect.gen(function* () {
    yield* world.open(PLATE);
    const { revision } = yield* world.draft;
    const onlyOver = { draft: revision, placing: SEEN };
    const next = { threadId, url: linkTo(ARM), onlyOver };
    // What is placed changes while it is read, such as a copy of the open part that comes back.
    const refused = yield* Effect.flip(
      world.together.openPart(next, () => new CadRequestError({ reason: "places-changed" })),
    );
    assert.deepInclude(refused, { reason: "places-changed" });
    assert.strictEqual((yield* world.draft).manifest?.source.elementId as string, PLATE);
    yield* world.together.openPart(next);
    assert.strictEqual((yield* world.draft).manifest?.source.elementId as string, ARM);
  }),
);

// E: a link that was meant for an empty thread takes the place of what the thread has by then.
const intoEmpty = ({ together }: World, tab: string) => {
  const input = { threadId, url: linkTo(tab), onlyIfEmpty: true };
  return (tab === ROBOT ? together.openRobot(input) : together.openPart(input)).pipe(
    Effect.as("open" as const),
    Effect.catchTags({ CadRequestError: ({ reason }) => Effect.succeed(reason) }),
  );
};

scenario("E a link for an empty thread leaves a part or a robot alone, and asks nothing", (world) =>
  Effect.gen(function* () {
    yield* world.open(PLATE);
    world.onshape.calls.length = 0;
    assert.equal(yield* intoEmpty(world, ARM), "has-a-cad");
    assert.equal(yield* intoEmpty(world, ROBOT), "has-a-cad");
    assert.lengthOf(world.onshape.calls, 0);
    assert.deepEqual(yield* world.heel, OLD);
    // Whoever chooses another part in the panel still gets it.
    yield* world.open(ARM);
    assert.deepEqual(yield* world.heel, { variable: "50 mm", feature: "50" });
  }),
);

scenario("E of two links that are read at the same time only the first one opens", (world) =>
  Effect.gen(function* () {
    const { onshape } = world;
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    onshape.before = (path) =>
      path.includes(PLATE) && path.endsWith("/features")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    const first = yield* Effect.forkChild(intoEmpty(world, PLATE));
    yield* Deferred.await(reached);
    const second = yield* Effect.forkChild(intoEmpty(world, ARM));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(released, undefined);
    assert.equal(yield* Fiber.join(first), "open");
    assert.equal(yield* Fiber.join(second), "has-a-cad");
    assert.deepEqual(yield* world.heel, OLD);
  }),
);

scenario("E one that was given up does not keep the next one waiting", (world) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    world.onshape.before = (path) =>
      path.includes(PLATE)
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.void;
    const first = yield* Effect.forkChild(intoEmpty(world, PLATE));
    yield* Deferred.await(reached);
    yield* Fiber.interrupt(first);
    assert.equal(yield* intoEmpty(world, ARM), "open");
  }),
);

scenario("E a new part that is begun after the look is not replaced", (world) =>
  Effect.gen(function* () {
    const { hooks, mirror } = world;
    hooks.afterLook = () => {
      hooks.afterLook = () => Effect.void;
      return mirror.startPart({ threadId }, "user").pipe(Effect.orDie, Effect.asVoid);
    };
    assert.equal(yield* intoEmpty(world, ARM), "has-a-cad");
    assert.lengthOf((yield* world.draft).workingFeatures, 0);
  }),
);

/** `reached` is when Onshape is asked for the first shape, which comes once `released`. */
const openShown = Effect.fnUntraced(function* ({ onshape, together }: World, untilShown = true) {
  const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
  onshape.before = (path) =>
    path.endsWith("/gltf")
      ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
      : Effect.void;
  const input = {
    threadId,
    url: linkTo(ROBOT),
    onlyIfEmpty: true,
    ...(untilShown ? { untilShown } : { openingId: "chat" }),
  };
  const opening = yield* together
    .openRobot(input)
    .pipe(
      Effect.as("shown" as const),
      Effect.catchTags({ CadRequestError: ({ reason }) => Effect.succeed(reason) }),
      Effect.forkChild,
    );
  return { reached, released, opening };
});

// A chat can send too early, wait for a slow shape, or leave an assembly behind on a cancelled save.
scenario("S the chat can read the parts while every shape is still on its way", (world) =>
  Effect.gen(function* () {
    const { reached, released, opening } = yield* openShown(world, false);
    yield* Deferred.await(reached);
    yield* Fiber.join(opening);
    const { assembly } = yield* world.assemblies.read({ threadId });
    assert.isNotEmpty(assembly.pieces);
    const now = yield* Stream.runHead(world.assemblies.status({ threadId }));
    assert.deepInclude(Option.getOrThrow(now), { isLoading: true, robot: null });
    yield* Deferred.succeed(released, undefined);
    assert.isOk((yield* world.robotStatus)?.robot);
  }),
);

// An interrupt that crosses the answer no longer has a running call to stop. Only this opening can go.
scenario("S a late stop from chat closes just its own loading assembly", (world) =>
  Effect.gen(function* () {
    const { assemblies } = world;
    const { reached, opening } = yield* openShown(world, false);
    yield* Deferred.await(reached);
    yield* Fiber.join(opening);
    yield* assemblies.cancel({ threadId, openingId: "chat" });
    assert.isUndefined(yield* world.robotShows);

    yield* assemblies.open({ threadId, url: linkTo(ROBOT), openingId: "next" });
    yield* assemblies.cancel({ threadId, openingId: "chat" });
    assert.isDefined(yield* world.robotShows);
    yield* assemblies.cancel({ threadId, openingId: "next" });
    assert.isUndefined(yield* world.robotShows);
  }),
);

// S: whoever waits for a robot hears of another one, too early, or never; whoever gives up leaves it there.
scenario("S answers once the robot is there, also with a part begun meanwhile", (world) =>
  Effect.gen(function* () {
    const { reached, released, opening } = yield* openShown(world);
    yield* Deferred.await(reached);
    yield* world.mirror.startPart({ threadId }, "user");
    yield* TestClock.adjust("1 second");
    assert.isUndefined(opening.pollUnsafe());
    yield* Deferred.succeed(released, undefined);
    assert.equal(yield* passTime(Fiber.join(opening)), "shown");
    assert.isOk((yield* world.robotStatus)?.robot);
  }),
);

scenario("S says so when the robot is cancelled, or Onshape ends it", (world) =>
  Effect.gen(function* () {
    const { reached, opening } = yield* openShown(world);
    yield* Deferred.await(reached);
    // Geometry can start before the panel has a revision to cancel.
    const { revision, isLoading, robot } = yield* world.assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status !== null),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    assert.isTrue(isLoading);
    assert.isNull(robot);
    yield* world.assemblies.cancel({ threadId, revision });
    assert.equal(yield* passTime(Fiber.join(opening)), "no-assembly");

    world.onshape.before = () => Effect.void;
    world.onshape.fails = (path) =>
      path.endsWith("/gltf") ? new OnshapeBlockedError({ reason: "limited" }) : null;
    const input = { threadId, url: linkTo(ROBOT), onlyIfEmpty: true, untilShown: true };
    const error = yield* passTime(Effect.flip(world.together.openRobot(input)));
    assert.equal(error._tag, "OnshapeBlockedError");
  }),
);

scenario("S giving up takes this robot away, and no other one", (world) =>
  Effect.gen(function* () {
    const { reached, opening } = yield* openShown(world);
    yield* Deferred.await(reached);
    yield* Fiber.interrupt(opening);
    assert.isUndefined(yield* world.robotShows);

    // Somebody else's is on its way. Whoever is refused because of it cannot take it away.
    const other = yield* openShown(world);
    yield* Deferred.await(other.reached);
    const input = { threadId, url: linkTo(ROBOT), onlyIfEmpty: true, untilShown: true };
    const refused = yield* Effect.flip(world.together.openRobot(input));
    assert.equal(refused.message, new CadRequestError({ reason: "has-a-cad" }).message);
    yield* Deferred.succeed(other.released, undefined);
    assert.equal(yield* passTime(Fiber.join(other.opening)), "shown");
  }),
);

scenario("S giving up while it is being saved takes it away as well", (world) =>
  Effect.gen(function* () {
    const { fs } = world;
    const [saving, goOn] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    // The last step of the save. Nobody has heard of the robot by then.
    const { rename } = fs;
    yield* Effect.addFinalizer(() => Effect.sync(() => Object.assign(fs, { rename })));
    Object.assign(fs, {
      rename: (from: string, to: string) =>
        (to.includes("threads")
          ? Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(goOn)))
          : Effect.void
        ).pipe(Effect.andThen(rename(from, to))),
    });
    const { opening } = yield* openShown(world, false);
    yield* Deferred.await(saving);
    const stopping = yield* Effect.forkChild(Fiber.interrupt(opening));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(goOn, undefined);
    yield* Fiber.join(stopping);
    assert.isUndefined(yield* world.robotShows);
  }),
);

scenario("E opening a part ends with its shape, like any other opening by the user", (world) =>
  Effect.gen(function* () {
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    world.onshape.before = (path) =>
      path.endsWith("/gltf")
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)))
        : Effect.void;
    const opening = yield* Effect.forkChild(intoEmpty(world, PLATE));
    yield* Deferred.await(reached);
    yield* TestClock.adjust("1 second");
    assert.isUndefined(opening.pollUnsafe());
    yield* Deferred.succeed(released, undefined);
    assert.equal(yield* Fiber.join(opening), "open");
  }),
);
