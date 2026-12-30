import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type CadAssemblyStatus,
  type CadLocalRebuild,
  CadBatchId,
  CadRequestError,
  type CadOperation,
  type CadPlaceablePart,
  type CadPlacing,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  ThreadId,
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
import * as Stream from "effect/Stream";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import recorded from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { importParts } from "../../mcp/toolkits/cad/localCopies.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import { mateChoices } from "../mates/previewMate.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import recordedEdges from "../models/fixtures/repeated-part-edges.json" with { type: "json" };
import * as CadModels from "../models/CadModels.ts";
import { cadModelPath } from "../models/modelPath.ts";
import { readModelHeader } from "../models/readModelHeader.ts";
import { syntheticGlb, syntheticTessellation } from "../models/syntheticTessellation.ts";
import * as OnshapeBridge from "../OnshapeBridge.ts";
import * as CadAssemblies from "./CadAssemblies.ts";
import * as CadPartAndRobot from "./CadPartAndRobot.ts";
import * as CadPlacedDrawing from "./CadPlacedDrawing.ts";
import * as CadPlacedParts from "./CadPlacedParts.ts";
import * as CadPlacedSends from "./CadPlacedSends.ts";
import { asInDraft, draftBodies } from "./draftBodies.ts";

// The failures (S1 to S8) are in the lane's list for drawing placed parts. The draft, the engine that rebuilds
// it and the robot's file are real. Onshape is stood in for, with a robot of one plate.

const id = (digit: string) => digit.repeat(24);
const threadId = ThreadId.make("thread-placed-drawing");
const [DOCUMENT, WORKSPACE, ROBOT, PLATE] = [id("d"), id("9"), id("a"), id("4")];
const bracket = Schema.decodeSync(Schema.Array(OnshapeFeature))(recorded.features);
const BASE = bracket.find(({ featureType }) => featureType === "extrude")!.featureId;
const decodeFeature = Schema.decodeSync(Schema.fromJsonString(OnshapeFeature));
/** The variable that the thickness of the bracket's base follows. */
const thickness = (expression: string): CadOperation => {
  const variable = bracket.find(({ name }) => name.includes("thk"))!;
  return {
    _tag: "update-feature",
    feature: decodeFeature(JSON.stringify(variable).replace('"12 mm"', JSON.stringify(expression))),
  };
};

const brace = { _tag: "draft", madeBy: BASE, nth: 0, since: 0 } satisfies CadPlaceablePart;
const plate = (partId = "PART") =>
  ({
    _tag: "known",
    source: {
      documentId: OnshapeDocumentId.make(DOCUMENT),
      elementId: OnshapeElementId.make(PLATE),
      // As it was when it was placed. The robot goes on.
      microversionId: OnshapeMicroversionId.make(id("1")),
      versionId: null,
      configuration: "default",
    },
    partId,
  }) satisfies CadPlaceablePart;

const makeWorld = Effect.gen(function* () {
  const { mirror, editAsUser, drawAsUser, syncFeatures, syncTables } = yield* importParts(
    new Map([[threadId, []]]),
  );
  const onshape = {
    now: id("1"),
    length: 0.2,
    offset: 0,
    isEmpty: false,
    calls: 0,
    beforePositions: Effect.void,
    recorded: null as Uint8Array | null,
    shaft: false,
    wheel: false,
  };
  const shape = () => {
    const result = syntheticTessellation([
      {
        id: "PART",
        size: [onshape.length, 0.05, 0.01],
        holes: 1,
        segments: 12,
        position: [0, 0, 0],
      },
    ]);
    if (onshape.shaft) {
      for (const facet of result.faces.bodies[0]!.faces[6]!.facets)
        for (const normal of facet.normals) {
          normal.x *= -1;
          normal.y *= -1;
        }
    }
    return result;
  };
  const answer = (path: string) => {
    const place = { documentId: DOCUMENT, documentMicroversion: onshape.now };
    if (onshape.wheel && path.startsWith("/assemblies/") && path.endsWith("/features")) {
      const connectors = ["Own", "Wheel"].map((featureId) => ({
        featureId,
        featureType: "mateConnector",
        namespace: "",
        suppressed: false,
        implicit: false,
        parameters: [
          { parameterId: "originType", value: "ON_ENTITY" },
          {
            parameterId: "originQuery",
            queries: [
              {
                btType: "BTMInferenceQueryWithOccurrence-1083",
                inferenceType: "CENTER",
                path: [featureId],
                deterministicIds: ["edge"],
                entityQuery: `query=qCompressed(1.0,"${featureId}",id);`,
                secondEntityQuery: "",
                secondDeterministicId: "",
              },
            ],
          },
        ],
      }));
      const features = [
        ...connectors,
        {
          featureId: "Axle",
          featureType: "mate",
          namespace: "",
          suppressed: false,
          parameters: [
            { parameterId: "mateType", value: "REVOLUTE" },
            {
              parameterId: "mateConnectorsQuery",
              queries: connectors.map(({ featureId }) => ({
                btType: "BTMFeatureQueryWithOccurrence-157",
                featureId,
                path: [],
              })),
            },
          ],
        },
      ];
      return {
        body: {
          isComplete: true,
          microversionSkew: false,
          sourceMicroversion: onshape.now,
          features,
          featureStates: Object.fromEntries(
            features.map(({ featureId }) => [featureId, { featureStatus: "OK", inactive: false }]),
          ),
        },
      };
    }
    if (path.startsWith("/assemblies/")) {
      const piece = {
        type: "Part",
        suppressed: false,
        partId: onshape.recorded ? "JSD" : "PART",
        elementId: PLATE,
      };
      const instances = [{ ...place, ...piece, id: "Own", name: "Plate <1>" }];
      const occurrences = [
        { path: ["Own"], transform: [1, 0, 0, onshape.offset, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      ];
      if (onshape.wheel) {
        instances.push({ ...place, ...piece, elementId: id("5"), id: "Wheel", name: "Wheel <1>" });
        occurrences.push({
          path: ["Wheel"],
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        });
        const features = [
          {
            id: "Axle",
            featureType: "mate",
            suppressed: false,
            featureData: {
              mateType: "REVOLUTE",
              matedEntities: occurrences.map(({ path }) => ({
                matedOccurrence: path,
                matedCS: { origin: [0, 0, 0], xAxis: [1, 0, 0], zAxis: [0, 0, 1] },
              })),
            },
          },
        ];
        return {
          body: {
            rootAssembly: {
              ...place,
              elementId: ROBOT,
              instances,
              occurrences: occurrences.map((one) => ({ ...one, fixed: false })),
              features,
              patterns: [],
            },
            subAssemblies: [],
          },
        };
      }
      return {
        body: {
          rootAssembly: { ...place, elementId: ROBOT, instances, occurrences },
          subAssemblies: [],
        },
      };
    }
    if (path.endsWith("/elements")) return { body: [{ id: ROBOT, name: "Practice robot" }] };
    if (path.endsWith("/gltf") && onshape.isEmpty) return { status: 400, body: {} };
    if (path.endsWith("/gltf")) return { bytes: onshape.recorded ?? syntheticGlb(shape().faces) };
    if (path.endsWith("/tessellatededges"))
      return {
        bytes: new TextEncoder().encode(
          JSON.stringify(onshape.recorded ? recordedEdges : shape().edges),
        ),
      };
    return { body: [] };
  };
  const layerBridge = Layer.succeed(OnshapeBridge.OnshapeBridge)({
    call: ({ path }) =>
      Effect.gen(function* () {
        if (path.startsWith("/assemblies/") && path.includes("/m/")) yield* onshape.beforePositions;
        onshape.calls += 1;
        return { status: 200, headers: {}, ...answer(path) };
      }),
    session: Stream.make({ _tag: "signed-in", accountId: id("c"), name: "Someone" } as never),
  });
  const services = yield* Layer.build(
    CadPlacedParts.layer.pipe(
      Layer.provideMerge(CadAssemblies.layer),
      Layer.provideMerge(CadLocalRebuilds.layer),
      Layer.provideMerge(Layer.succeed(CadMirror.CadMirror)(mirror)),
      Layer.provideMerge(CadModels.layer),
      Layer.provide(layerBridge),
      Layer.provide(AssetSigner.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const assemblies = Context.get(services, CadAssemblies.CadAssemblies);
  const placed = Context.get(services, CadPlacedParts.CadPlacedParts);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const rebuilds = Context.get(services, CadLocalRebuilds.CadLocalRebuilds);
  const gate = {
    /** Holds a drawing that looks for a shape, while it is set. */
    before: (): Effect.Effect<void> => Effect.void,
    /** The robot's file is still the one from before a sync. */
    isBehind: false,
    /** Some of the shapes in the file are still to be confirmed by Onshape. */
    isConfirming: false,
    evicted: false,
    comparison: null as "same" | "differs" | null,
    positionsDiffer: false,
    comparisons: 0,
    beforeComparison: Effect.void,
    afterExactSave: Effect.void,
    /** What a rebuild of the draft gives instead, while it is set. */
    rebuilt: null as ReturnType<typeof rebuilds.rebuild> | null,
  };
  yield* assemblies.open({
    threadId,
    url: `https://cad.onshape.com/documents/${DOCUMENT}/w/${WORKSPACE}/e/${ROBOT}`,
  });
  const robotWhen = (is: (robot: NonNullable<CadAssemblyStatus["robot"]>) => boolean) =>
    assemblies.status({ threadId }).pipe(
      Stream.filter((status) => !!status?.robot && !status.isLoading && is(status.robot)),
      Stream.runHead,
      Effect.map((status) => Option.getOrThrow(status)!.robot!),
    );
  yield* robotWhen(() => true);
  const assemblyRef = (yield* assemblies.read({ threadId })).assembly.ref;
  /** What hands placed parts to a send. It has the real list, which reads the robot itself. */
  const startSendsWith = (over: CadAssemblies.CadAssemblies["Service"]) =>
    Layer.build(
      CadPlacedSends.layer.pipe(
        Layer.provide(Layer.merge(CadPlacedDrawing.layer, CadPartAndRobot.layer)),
      ),
    ).pipe(
      Effect.map(Context.get(CadPlacedSends.CadPlacedSends)),
      Effect.provideService(CadAssemblies.CadAssemblies, over),
      Effect.provideService(CadLocalRebuilds.CadLocalRebuilds, {
        ...rebuilds,
        rebuild: (input) => Effect.suspend(() => gate.rebuilt ?? rebuilds.rebuild(input)),
      }),
      Effect.provide(services),
    );
  return {
    onshape,
    assemblies,
    placed,
    mirror,
    models: Context.get(services, CadModels.CadModels),
    editAsUser,
    drawAsUser,
    syncFeatures,
    syncTables,
    robotWhen,
    /** The selected tab of the assembly, using the real draft revision. */
    inRobot: Layer.build(Layer.fresh(CadPlacedDrawing.layer)).pipe(
      Effect.map(Context.get(CadPlacedDrawing.CadPlacedDrawing)),
      Effect.provideService(CadAssemblies.CadAssemblies, {
        ...assemblies,
        drawDraft: (input) =>
          assemblies
            .drawDraft(input)
            .pipe(Effect.tap((drawing) => (drawing?.exact ? gate.afterExactSave : Effect.void))),
        readDraftDrawing: (input) =>
          gate.evicted
            ? Effect.fail(new CadRequestError({ reason: "no-model" }))
            : assemblies.readDraftDrawing(input),
      }),
      Effect.provideService(CadLocalRebuilds.CadLocalRebuilds, {
        ...rebuilds,
        comparePreview: ({ positionsDiffer }) => {
          gate.positionsDiffer = positionsDiffer ?? false;
          gate.comparisons++;
          return Effect.as(gate.beforeComparison, gate.comparison);
        },
        rebuild: (input) => Effect.suspend(() => gate.rebuilt ?? rebuilds.rebuild(input)),
      }),
      Effect.provideService(CadMirror.CadMirror, {
        ...mirror,
        readDraft: (input) =>
          mirror.readDraft(input).pipe(
            Effect.map((draft) => ({
              ...draft,
              manifest: {
                ...draft.manifest!,
                source: { ...assemblyRef, elementId: OnshapeElementId.make(PLATE) },
              },
            })),
          ),
      }),
      Effect.provide(services),
    ),
    /** Starts the service. A second time is as after a restart. */
    start: Layer.build(Layer.fresh(CadPlacedDrawing.layer)).pipe(
      Effect.map(Context.get(CadPlacedDrawing.CadPlacedDrawing)),
      Effect.provideService(CadAssemblies.CadAssemblies, {
        ...assemblies,
        status: (input) =>
          assemblies
            .status(input)
            .pipe(
              Stream.map((status) =>
                gate.isBehind && status?.robot
                  ? { ...status, robot: { ...status.robot, revision: status.robot.revision - 1 } }
                  : gate.isConfirming && status?.robot
                    ? { ...status, robot: { ...status.robot, isUnconfirmed: true } }
                    : status,
              ),
            ),
        shapeOf: (input) => Effect.andThen(Effect.suspend(gate.before), assemblies.shapeOf(input)),
      }),
      Effect.provideService(CadLocalRebuilds.CadLocalRebuilds, {
        ...rebuilds,
        rebuild: (input) => Effect.suspend(() => gate.rebuilt ?? rebuilds.rebuild(input)),
      }),
      Effect.provide(services),
    ),
    /** A model with all faces made by this feature, optionally with another solid. */
    saveSynced: Effect.fn("saveSynced")(function* (
      madeBy: OnshapeFeatureId,
      partId = "OLD",
      added = false,
    ) {
      const { source } = (yield* mirror.readDraft({ threadId })).manifest!;
      const ids = added ? [partId, "NEW"] : [partId];
      const { faces, edges } = syntheticTessellation(
        ids.map((id, x) => ({
          id,
          size: [0.1, 0.1, 0.1],
          holes: 0,
          segments: 8,
          position: [x, 0, 0],
        })),
      );
      const ofOld = faces.bodies.flatMap((body) => body.faces.map((face) => face.id));
      const models = Context.get(services, CadModels.CadModels);
      yield* models.save({
        threadId,
        source: { _tag: "synced", base: source },
        microversionId: source.microversionId,
        facesGlb: syntheticGlb(faces),
        edgesJson: new TextEncoder().encode(JSON.stringify(edges)),
        partColors: new Map(),
        solidParts: new Map(),
        faceFeatureIds: new Map(ofOld.map((face) => [face, [madeBy]])),
      });
      return (yield* models.read({ threadId, source: { _tag: "synced", base: source } })).modelId;
    }),
    /** With the draft as it is by then. */
    takeNow: (
      sends: CadPlacedSends.CadPlacedSends["Service"],
      list: Pick<CadPlacing, "on" | "revision">,
    ) =>
      Effect.flatMap(mirror.readDraft({ threadId }), ({ revision: draftRevision }) =>
        sends.take({ threadId, ...list, draftRevision }),
      ),
    startSends: startSendsWith(assemblies),
    startSendsWith,
    gate,
    place: Effect.fn("place")(function* (name: string, part: CadPlaceablePart) {
      const { on, revision } = yield* placed.read({ threadId });
      const at = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5, 0, 0, 1];
      const { historySince: since } = yield* mirror.readDraft({ threadId });
      const now = part._tag === "draft" ? { ...part, since } : part;
      const edits = [{ _tag: "place", name, part: now, place: at }] as const;
      const { parts } = yield* placed.edit({ threadId, on, revision, edits }, "agent");
      return parts.at(-1)!.placedId;
    }),
    headerOf: (id: string) => readModelHeader(cadModelPath(path, stateDir, id)),
    /** How large a part of the robot's file is, in millimeters, the shortest side first. */
    sizeOf: Effect.fn("sizeOf")(function* (partId: string) {
      const robot = yield* robotWhen(() => true);
      const file = cadModelPath(path, stateDir, robot.modelId);
      const { parts, meshes } = yield* readModelHeader(file);
      const { min, max } = meshes[parts.find((part) => part.partId === partId)!.mesh]!.bounds;
      const sides = max.map((side, axis) => Math.round((side - min[axis]!) * 1_000));
      return sides.toSorted((a, b) => a - b);
    }),
  };
});
type World = Effect.Success<typeof makeWorld>;
const live = <A, E>(
  name: string,
  test: (world: World) => Effect.Effect<A, E, Effect.Services<typeof makeWorld>>,
) =>
  it.live(name, () =>
    makeWorld.pipe(
      Effect.flatMap(test),
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cad-placed-drawing-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
const has =
  (...ids: ReadonlyArray<string>) =>
  ({ placed }: NonNullable<CadAssemblyStatus["robot"]>) =>
    placed.length === ids.length && ids.every((id) => placed.some((one) => one.placedId === id));

live("a local edit moves a wheel only with both matching connector picks", (world) =>
  Effect.gen(function* () {
    world.onshape.wheel = true;
    yield* world.assemblies.sync({ threadId });
    const robot = yield* world.robotWhen(() => true);
    const drawing = yield* world.inRobot;
    yield* world.drawAsUser(threadId, bracket);
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const modelId = yield* world.saveSynced(BASE);
    const base = {
      query: 'qCompressed(1.0,"Own",id)',
      partId: "PART",
      at: [0, 0, 0],
      x: [1, 0, 0],
      z: [0, 0, 1],
    };
    const made = { name: "Plate", partId: "OLD", syncedPartId: "PART" };
    const result = {
      draftRevision,
      modelId: null,
      features: [],
      leftOut: [],
      stop: { featureId: null, reason: "not-supported", message: "Custom" },
      partly: {
        modelId,
        made: [made],
        doubtful: [],
        features: [],
        leftOut: [],
        centers: [{ ...base, partId: "OLD", at: [0, 0, 0.05] }],
        baseCenters: [base],
      },
    } satisfies NonNullable<CadLocalRebuild["result"]>;
    const calls = world.onshape.calls;
    for (const bad of [
      { baseCenters: [] },
      { baseCenters: [{ ...base, at: [0, 0, 0.01] }] },
      { centers: [] },
      { made: [made, made] },
      { made: [made, { name: "Other", partId: "missing", syncedPartId: "OTHER" }] },
    ]) {
      const unsafe = {
        ...result,
        partly: { ...result.partly, level: "probable" as const, ...bad },
      };
      const seen = yield* drawing
        .withDraft({ threadId }, Stream.make({ rebuilding: null, result: unsafe }), () =>
          Stream.make({ _tag: "building" as const, draftRevision }),
        )
        .pipe(Stream.take(2), Stream.runCollect, Effect.timeout("5 seconds"));
      expect(seen[0]).toMatchObject({ result: unsafe, placingDraft: true });
      expect(seen.at(-1)?.placingDraft).toBeUndefined();
      expect(seen.at(-1)?.drawing).toBeUndefined();
      expect(seen.at(-1)?.preview?._tag).toBe("building");
    }
    // A move in place preserves the part id but has no connector evidence.
    world.gate.rebuilt = Effect.succeed({
      ...result,
      partly: { modelId, made: [made], bodyPreview: true, doubtful: [], features: [], leftOut: [] },
    });
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    expect(yield* drawing.mateTargets({ threadId, id: "Own", forPicture: "fixed" })).toBeNull();
    // Even if the preview is already under way, release the marks when placement fails.
    const building = {
      rebuilding: null,
      preview: { _tag: "building" as const, draftRevision },
      result: { ...result, partly: { ...result.partly, level: "probable" as const, centers: [] } },
    };
    const held = yield* drawing
      .withDraft({ threadId }, Stream.make(building))
      .pipe(Stream.take(2), Stream.runCollect, Effect.timeout("5 seconds"));
    expect(held).toEqual([{ ...building, placingDraft: true }, building]);
    // A cutter can miss the local solids but still change a part on Onshape.
    // Even matching centers and an empty doubtful list cannot authorize motion.
    const withoutLevel = () =>
      drawing
        .withDraft({ threadId }, Stream.make({ rebuilding: null, result }), () =>
          Stream.make({ _tag: "building" as const, draftRevision }),
        )
        .pipe(Stream.take(2), Stream.runCollect, Effect.timeout("5 seconds"));
    expect((yield* withoutLevel()).at(-1)?.preview?._tag).toBe("building");
    world.gate.rebuilt = Effect.succeed({
      ...result,
      partly: { ...result.partly, level: "probable" },
    });
    const drawn = yield* drawing.latestDraft({ threadId });
    expect(drawn?.exact).toBe(false);
    expect(drawn?.preview).toBeUndefined();
    expect(drawn?.moved?.map(({ id, place }) => [id, place[14]])).toEqual([["Wheel", 0.05]]);
    const header = yield* world.headerOf(drawn!.modelId);
    expect(header.parts.find((part) => part.partId === "Wheel")?.transform[14]).toBeCloseTo(0.05);
    const wheel = yield* drawing.mateTargets({ threadId, id: "Wheel", forPicture: "fixed" });
    const { assembly } = yield* world.assemblies.read({ threadId });
    expect(wheel?.place[14]).toBeCloseTo(0.05);
    expect(
      mateChoices(assembly, "Wheel", wheel!).some(({ seat }) => seat.kind === "connector"),
    ).toBe(false);
    expect(wheel?.draft?.replaced).toBe(true);
    expect((yield* withoutLevel()).at(-1)?.preview?._tag).toBe("building");
    expect((yield* world.robotWhen(() => true)).modelId).toBe(robot.modelId);
    expect(world.onshape.calls).toBe(calls);
  }),
);

live("a new solid outside the robot does not block a fixed feature edit", (world) =>
  Effect.gen(function* () {
    world.onshape.wheel = true;
    yield* world.assemblies.sync({ threadId });
    yield* world.robotWhen(() => true);
    const drawing = yield* world.inRobot;
    yield* world.drawAsUser(threadId, bracket);
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const modelId = yield* world.saveSynced(BASE, "OLD", true);
    world.gate.rebuilt = Effect.succeed({
      draftRevision,
      modelId: null,
      features: [],
      leftOut: [],
      stop: { featureId: null, reason: "not-supported", message: "Custom" },
      partly: {
        modelId,
        doubtful: [],
        features: [],
        leftOut: [],
        made: [
          { name: "Plate", partId: "OLD", syncedPartId: "PART" },
          { name: "Extra", partId: "NEW" },
        ],
      },
    });
    const drawn = yield* drawing.latestDraft({ threadId });
    expect(drawn?.replacements).toEqual([{ id: "Own", partId: "OLD" }]);
    expect(drawn?.moved).toBeUndefined();
  }),
);

live("a stopped size edit needs a level even for a fixed part with no warnings", (world) =>
  Effect.gen(function* () {
    const elementId = OnshapeElementId.make(id("f"));
    yield* world.syncTables(threadId, [
      {
        variableStudioReference: { referenceElementId: elementId },
        variables: [
          {
            type: "LENGTH",
            name: "height",
            expression: "42 mm",
            value: "0.042 m",
            description: "",
          },
        ],
      },
    ]);
    const { revision } = yield* world.mirror.readDraft({ threadId });
    yield* world.mirror.updateDraft(
      {
        threadId,
        revision,
        operations: [],
        variableChanges: [{ elementId, name: "height", expression: "60 mm" }],
      },
      "user",
    );
    const drawing = yield* world.inRobot;
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const result = {
      draftRevision,
      modelId: null,
      features: [],
      leftOut: [],
      stop: { featureId: null, reason: "failed", message: "Dependent cut" },
      partly: {
        modelId: yield* world.saveSynced(BASE),
        made: [{ name: "Plate", partId: "OLD", syncedPartId: "PART" }],
        doubtful: [],
        features: [],
        leftOut: [],
      },
    } satisfies NonNullable<CadLocalRebuild["result"]>;
    world.gate.rebuilt = Effect.succeed(result);
    const calls = world.onshape.calls;
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    const allowed = { ...result, partly: { ...result.partly, level: "probable" as const } };
    // A partial file may be ready first. It may move the assembly only for
    // this revision, and must never make a waiting agent see a finished result.
    const early = {
      rebuilding: draftRevision,
      result: null,
      partPicture: {
        currentBase: true as const,
        draftRevision,
        source: {
          ...(yield* world.assemblies.read({ threadId })).assembly.ref,
          elementId: OnshapeElementId.make(PLATE),
        },
        modelId: allowed.partly.modelId,
        partly: allowed.partly,
        result: allowed,
      },
    };
    const staged = yield* drawing.withDraft({ threadId }, Stream.make(early)).pipe(
      Stream.takeUntil((state) => !!state.drawing),
      Stream.runCollect,
      Effect.timeout("5 seconds"),
    );
    expect(staged.at(-1)).toMatchObject({
      rebuilding: draftRevision,
      result: null,
      drawing: { draftRevision, exact: false, partModelId: allowed.partly.modelId },
    });
    const stale = yield* drawing
      .withDraft({ threadId }, Stream.make({ ...early, rebuilding: draftRevision + 1 }))
      .pipe(Stream.take(1), Stream.runCollect, Effect.timeout("5 seconds"));
    expect(stale.some((state) => state.drawing)).toBe(false);
    const painted = yield* Deferred.make<void>();
    const updates = yield* drawing
      .withDraft(
        { threadId },
        Stream.make({ rebuilding: null, result: allowed }).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.await(painted).pipe(Effect.as({ rebuilding: null, result })),
            ),
          ),
        ),
        (_, revision) => Stream.make({ _tag: "building" as const, draftRevision: revision }),
      )
      .pipe(
        Stream.tap((state) => (state.drawing ? Deferred.succeed(painted, undefined) : Effect.void)),
        Stream.takeUntil((state) => !!state.preview),
        Stream.runCollect,
        Effect.timeout("5 seconds"),
      );
    expect(updates.some((state) => state.drawing?.exact === false)).toBe(true);
    expect(updates.at(-1)?.preview).toEqual({ _tag: "building", draftRevision });
    expect(
      updates.filter((state) => state.result === result).every((state) => !state.drawing),
    ).toBe(true);
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    expect(yield* drawing.mateTargets({ threadId, id: "Own", forPicture: "fixed" })).toBeNull();
    expect(world.onshape.calls).toBe(calls);
    // The robot has moved on to another version. It no longer needs that draft.
    world.onshape.now = id("2");
    yield* world.assemblies.sync({ threadId });
    yield* world.robotWhen(() => true);
    let requests = 0;
    yield* drawing
      .withDraft({ threadId }, Stream.make({ rebuilding: null, result }), () => {
        requests++;
        return Stream.make(null);
      })
      .pipe(Stream.take(2), Stream.runDrain, Effect.timeoutOption("100 millis"));
    expect(requests).toBe(0);
  }),
);

// The held picture is separate from the verdict. Compare it only once the
// whole exact studio is available, and keep its evidence off the wire.
live("compares a retained size picture against the finished branch drawing", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.inRobot;
    yield* world.drawAsUser(threadId, bracket);
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const { assembly } = yield* world.assemblies.read({ threadId });
    const afterSend = {
      source: { ...assembly.ref, elementId: OnshapeElementId.make(PLATE) },
      robot: assembly.ref.elementId,
      draftRevision,
      modelId: "held",
      baseModelId: "original",
    };
    const partly = {
      level: "probable" as const,
      modelId: yield* world.saveSynced(BASE),
      features: [],
      leftOut: [],
      made: [{ name: "Plate", partId: "OLD", syncedPartId: "PART" }],
      doubtful: [],
    };
    const state = {
      rebuilding: null,
      result: {
        draftRevision,
        modelId: null,
        features: [],
        leftOut: [],
        stop: { featureId: null, reason: "not-supported" as const, message: "Custom" },
      },
      picture: {
        ...afterSend,
        partly,
        partModelId: partly.modelId,
        replacements: [],
        positions: assembly.pieces,
      },
      afterSend,
      preview: {
        _tag: "ready" as const,
        draftRevision,
        batchId: CadBatchId.make("checked"),
        partIds: ["PART"],
        featureIds: {},
        modelId: yield* world.saveSynced(BASE, "PART"),
        microversionId: OnshapeMicroversionId.make(world.onshape.now),
      },
    };
    world.gate.comparison = "differs";
    const answer = yield* drawing.withDraft({ threadId }, Stream.make(state)).pipe(
      Stream.filter((state) => state.drawing?.comparison?.same === false),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeout("5 seconds"),
    );
    expect(answer.drawing?.comparison?.localModelId).toBe("held");
    expect(answer).not.toHaveProperty("picture");
    expect(world.gate.comparisons).toBe(1);
    expect(world.gate.positionsDiffer).toBe(false);
  }),
);

for (const [level, outcome] of [
  ["proven", "same"],
  ["probable", "same"],
  ["probable", "differs"],
  ["probable", "moved"],
  ["probable", "unknown"],
  ["probable", "early"],
  ["probable", "interrupted after save"],
  ["probable", "pending verdict"],
  ["probable", "missing shape"],
  ["probable", "no list"],
  ["probable", "failed"],
] as const)
  live(`checks a ${level} robot against the actual preview (${outcome})`, (world) =>
    Effect.gen(function* () {
      const drawing = yield* world.inRobot;
      yield* world.drawAsUser(threadId, bracket);
      const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
      const partly = {
        level,
        modelId: yield* world.saveSynced(BASE),
        features: [],
        leftOut: [],
        made: [{ name: "Plate", partId: "OLD", syncedPartId: "PART" }],
        doubtful: [{ name: "Bracket", partId: "other" }],
        ...(level === "probable" && { missesParts: true as const }),
      };
      const local = {
        rebuilding: null,
        preview: { _tag: "building", draftRevision },
        result: {
          draftRevision,
          modelId: null,
          features: [],
          leftOut: [],
          stop: { featureId: null, reason: "not-supported", message: "Custom" },
          partly,
        },
      } satisfies CadLocalRebuild;
      // The exact branch can arrive between the preview and the strict
      // verdict. Its comparison must survive that change of status.
      const pending =
        outcome === "pending verdict"
          ? {
              rebuilding: draftRevision,
              result: null,
              partPicture: {
                currentBase: true as const,
                result: local.result,
                source: {
                  ...(yield* world.assemblies.read({ threadId })).assembly.ref,
                  elementId: OnshapeElementId.make(PLATE),
                },
              },
            }
          : undefined;
      const early =
        outcome === "early" || outcome === "failed" || outcome === "interrupted after save";
      const unavailable =
        outcome === "missing shape" || outcome === "no list" || outcome === "failed";
      const painted = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const repeated = yield* Deferred.make<void>();
      // The verdict replaces the pending status after the exact drawing is
      // cached, but before this subscription receives it.
      if (outcome === "interrupted after save")
        world.gate.afterExactSave = Deferred.succeed(checked, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      // A slow surface comparison must not keep the checked drawing from the viewer.
      world.gate.beforeComparison = Deferred.await(repeated);
      world.gate.comparison =
        outcome === "unknown" ? null : outcome === "differs" || pending ? "differs" : "same";
      const exact = Effect.gen(function* () {
        yield* Deferred.await(painted);
        if (outcome === "moved") world.onshape.offset = 0.048;
        return {
          ...local,
          preview: {
            _tag: "ready",
            draftRevision,
            batchId: CadBatchId.make("checked"),
            ...(outcome !== "no list" && {
              partIds: outcome === "missing shape" ? ["PART", "NOT_INSTANCED"] : ["PART"],
            }),
            featureIds: {},
            modelId: yield* world.saveSynced(BASE, "PART"),
            microversionId: OnshapeMicroversionId.make(world.onshape.now),
          },
        } satisfies CadLocalRebuild;
      });
      const states = yield* drawing
        .withDraft(
          { threadId },
          Stream.make({ ...local, ...pending }).pipe(
            Stream.concat(
              Stream.fromEffect(
                Effect.orDie(exact).pipe(
                  Effect.map((state) =>
                    early
                      ? {
                          ...state,
                          preview: { ...state.preview, checking: true as const },
                        }
                      : { ...state, ...pending },
                  ),
                ),
              ),
            ),
            // A new status for the same preview can arrive while its marks are still visible.
            Stream.concat(
              Stream.fromEffect(
                Deferred.await(checked).pipe(
                  Effect.andThen(exact),
                  Effect.map((state) => ({
                    ...state,
                    ...(outcome === "failed" && {
                      preview: {
                        _tag: "unavailable" as const,
                        draftRevision,
                        reason: "offline" as const,
                      },
                    }),
                    result: { ...state.result, partly: { ...partly } },
                  })),
                  Effect.orDie,
                ),
              ),
            ),
          ),
        )
        .pipe(
          Stream.tap((state) =>
            Effect.gen(function* () {
              if (!state.drawing) return;
              if (!state.drawing.exact) return yield* Deferred.succeed(painted, undefined);
              if (yield* Deferred.succeed(checked, undefined)) {
                if (early) expect(world.gate.comparisons).toBe(0);
                if (!unavailable || early)
                  expect(state.drawing.comparison?.same).toBe(outcome === "moved" ? false : null);
                expect((yield* drawing.latestDraft({ threadId }))?.modelId).toBe(
                  state.drawing.modelId,
                );
              } else yield* Deferred.succeed(repeated, undefined);
            }),
          ),
          Stream.dropWhile((state) => !state.drawing),
          Stream.takeUntil(
            (state) =>
              state.drawing?.exact === true &&
              state.result !== null &&
              state.result.partly !== partly &&
              (outcome === "moved" || state.drawing.comparison?.same !== null),
          ),
          Stream.runCollect,
          Effect.timeout("5 seconds"),
        );
      const first = states.find((state) => state.drawing)?.drawing;
      expect(first?.exact).toBe(false);
      expect(first?.preview).toBeUndefined();
      const answer = states.at(-1)?.drawing;
      expect(answer?.exact).toBe(true);
      expect(world.gate.comparisons).toBe(unavailable ? 0 : 1);
      expect(world.gate.positionsDiffer).toBe(outcome === "moved");
      expect(answer?.partModelId).not.toBe(partly.modelId);
      expect(answer?.comparison).toEqual(
        outcome === "unknown" || unavailable
          ? undefined
          : {
              localModelId: first!.modelId,
              same:
                outcome === "same" || outcome === "early" || outcome === "interrupted after save",
            },
      );
      const persisted = yield* drawing.latestDraft({ threadId });
      expect(persisted?.modelId).toBe(answer!.modelId);
      expect(persisted?.comparison).toBeUndefined();
    }),
  );

// A saved part may have lost its assembly file. Release Main during a
// remote placement, but keep waiting for an assembly found on disk.
live("reports a missing saved assembly while Onshape is still solving its positions", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.inRobot;
    yield* world.drawAsUser(threadId, bracket);
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const part = {
      rebuilding: draftRevision,
      result: null,
      preview: {
        _tag: "ready",
        draftRevision,
        batchId: CadBatchId.make("preview"),
        microversionId: OnshapeMicroversionId.make(world.onshape.now),
        featureIds: {},
        modelId: yield* world.saveSynced(BASE, "PART"),
      },
    } satisfies CadLocalRebuild;
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    world.onshape.beforePositions = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
    );
    const placing = yield* Deferred.make<void>();
    const read = () =>
      drawing.withDraft({ threadId }, Stream.make(part)).pipe(
        Stream.tap((state) =>
          state.placingDraft ? Deferred.succeed(placing, undefined) : Effect.void,
        ),
        Stream.takeUntil((state) => !!state.drawing),
        Stream.runCollect,
        Effect.timeout("5 seconds"),
      );
    const pending = yield* Effect.forkScoped(read());
    yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
    yield* Deferred.await(placing).pipe(Effect.timeout("2 seconds"));
    yield* Deferred.succeed(resume, undefined);
    const states = yield* Fiber.join(pending);
    expect(states[0]).toEqual(part);
    expect(states[1]).toEqual({ ...part, placingDraft: true });
    expect(states[2]?.drawing?.exact).toBe(true);
    const calls = world.onshape.calls;
    expect(yield* read()).toEqual([part, states[2]]);
    expect(world.onshape.calls).toBe(calls);
  }),
);

// A local id is not a synced id. A late rebuild must not displace an exact drawing or follow an
// edit. A lookup without the panel must not need a subscription or make any Onshape calls.
// A missing drawing, a stale revision or an unmatched copy must never give picks on the old plate.
live("the assembly follows the partial and exact draft, never an old revision", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.inRobot;
    const targets = drawing.mateTargets({ threadId, id: "Own", forPicture: "fixed" });
    const copyId = yield* world.place("Copy of the plate", plate());
    yield* drawing.draw({ threadId });
    yield* world.robotWhen(has(copyId));
    expect((yield* targets)?.targets.some((one) => one.kind === "hole")).toBe(true);
    yield* world.drawAsUser(threadId, bracket);
    const calls = world.onshape.calls;
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const { modelId: baseModelId } = yield* world.robotWhen(() => true);
    const modelId = yield* world.saveSynced(BASE);
    const local = {
      rebuilding: null,
      result: {
        draftRevision,
        modelId: null,
        features: [],
        leftOut: [],
        stop: { featureId: null, reason: "not-supported", message: "Custom" },
        partly: {
          modelId,
          made: [{ name: "Plate", partId: "OLD", syncedPartId: "PART" }],
          doubtful: [],
          features: [],
          leftOut: [],
        },
      },
    } satisfies CadLocalRebuild;
    const shown = (state: CadLocalRebuild) =>
      drawing.withDraft({ threadId }, Stream.make(state)).pipe(
        Stream.filter((next) => next.drawing !== undefined),
        Stream.runHead,
        Effect.map((one) => Option.getOrThrow(one).drawing!),
        Effect.timeout("5 seconds"),
      );
    // One solid may already fit while another still has the old size. Neither the
    // picture nor the targets may use that mixture, even before the panel opens.
    const leftOut = [{ featureId: bracket[0]!.featureId, name: "Arm", change: "edited" as const }];
    for (const partial of [
      { doubtful: [{ partId: "other", name: "Arm" }] },
      { missesParts: true as const },
      { level: "proven" as const, missesParts: true as const },
      { level: "proven" as const, leftOut },
      { level: "probable" as const, leftOut },
      { leftOut },
    ]) {
      world.gate.rebuilt = Effect.succeed({
        ...local.result,
        partly: { ...local.result.partly, ...partial },
      });
      expect(yield* drawing.latestDraft({ threadId })).toBeNull();
      expect(yield* targets).toBeNull();
    }
    // A partial model still has to account for every edit even without a stop.
    world.gate.rebuilt = Effect.succeed({
      ...local.result,
      stop: null,
      partly: { ...local.result.partly, level: "proven", leftOut },
    });
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    // An apparently complete result has a mapping for a different body, but
    // cannot attach the one the assembly uses. Ask for the same exact preview.
    const ambiguous = {
      ...local.result,
      partly: {
        ...local.result.partly,
        made: [
          { name: "Arm", partId: "arm", syncedPartId: "OTHER" },
          { name: "Plate", partId: "OLD" },
        ],
      },
    };
    world.gate.rebuilt = Effect.succeed(ambiguous);
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    const fallback = yield* drawing
      .withDraft(
        { threadId },
        Stream.make({ rebuilding: null, result: ambiguous }),
        (_, revision) => Stream.make({ _tag: "building" as const, draftRevision: revision }, null),
      )
      .pipe(Stream.take(3), Stream.runCollect, Effect.timeout("5 seconds"));
    expect(fallback[1]?.preview).toEqual({ _tag: "building", draftRevision });
    // Send took over while the preview waited. Its progress must disappear.
    expect(fallback[2]).toEqual({ rebuilding: null, result: ambiguous });
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    world.gate.rebuilt = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(resume)),
      Effect.as(local.result),
    );
    const waiting = yield* Effect.forkScoped(drawing.latestDraft({ threadId }));
    yield* Deferred.await(started);
    const first = yield* shown(local);
    expect(first).toMatchObject({
      draftRevision,
      baseModelId,
      exact: false,
      partModelId: modelId,
      replacements: [{ id: "Own", partId: "OLD" }],
    });
    expect(first.modelId).not.toBe(baseModelId);
    const localPick = yield* targets;
    expect(localPick?.modelId).toBe(first.modelId);
    expect(localPick?.targets.map((one) => one.kind)).toEqual(Array(6).fill("flat"));
    expect(yield* drawing.mateTargets({ threadId, id: copyId })).toBeNull();
    world.gate.evicted = true;
    expect(yield* targets).toBeNull();
    world.gate.evicted = false;
    const exact = {
      ...local,
      preview: {
        _tag: "ready",
        draftRevision,
        batchId: CadBatchId.make("preview"),
        microversionId: OnshapeMicroversionId.make(world.onshape.now),
        featureIds: {},
        modelId: yield* world.saveSynced(BASE, "PART"),
      },
    } satisfies CadLocalRebuild;
    // No solved positions for this version. Keep the Part Studio usable and end the assembly wait.
    const wrong = {
      ...exact,
      preview: { ...exact.preview, microversionId: OnshapeMicroversionId.make(id("7")) },
    };
    const failed = yield* drawing.withDraft({ threadId }, Stream.make(wrong)).pipe(
      Stream.takeUntil((s) => s.preview?._tag === "ready" && !!s.preview.assemblyUnavailable),
      Stream.runCollect,
      Effect.timeout("5 seconds"),
    );
    expect(failed.at(-1)?.preview).toEqual({ ...wrong.preview, assemblyUnavailable: true });
    world.onshape.offset = 0.048;
    // A late synced shape has restarted the local worker. The preview already has all the parts.
    const ready = yield* shown({ ...exact, rebuilding: draftRevision, result: null });
    expect(yield* shown(exact)).toEqual(ready);
    // A late local restart can hide a fallback preview, or lose the link to its Send
    // when the new result covers every solid. Neither may carry over to a new edit.
    const painted = yield* Deferred.make<void>();
    const restarted = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const stream = Stream.make(exact).pipe(
      Stream.concat(
        Stream.fromEffect(
          Deferred.await(painted).pipe(Effect.as({ rebuilding: draftRevision, result: null })),
        ),
      ),
      Stream.concat(Stream.fromEffect(Deferred.await(restarted).pipe(Effect.as(local)))),
      Stream.concat(
        Stream.fromEffect(
          Deferred.await(completed).pipe(
            Effect.as({ rebuilding: draftRevision + 1, result: null }),
          ),
        ),
      ),
    );
    const updates = yield* drawing.withDraft({ threadId }, stream).pipe(
      Stream.tap((state) =>
        Effect.gen(function* () {
          if (state.preview && state.drawing) yield* Deferred.succeed(painted, undefined);
          if (state.rebuilding === draftRevision) yield* Deferred.succeed(restarted, undefined);
          if (state.result && (yield* Deferred.isDone(restarted)))
            yield* Deferred.succeed(completed, undefined);
        }),
      ),
      Stream.takeUntil((state) => state.rebuilding === draftRevision + 1),
      Stream.runCollect,
      Effect.timeout("5 seconds"),
    );
    for (const state of updates.slice(1, -1)) {
      expect(state.drawing).toEqual(ready);
      expect(state.preview).toEqual(exact.preview);
    }
    expect(updates.at(-1)).toEqual({ rebuilding: draftRevision + 1, result: null });
    expect(ready).toMatchObject({
      draftRevision,
      baseModelId,
      exact: true,
      partModelId: exact.preview.modelId,
      replacements: [{ id: "Own", partId: "PART", changed: true }],
    });
    yield* Deferred.succeed(resume, undefined);
    expect(yield* Fiber.join(waiting)).toEqual(ready);
    world.gate.rebuilt = Effect.die("A closed panel should still have its exact drawing");
    expect(yield* drawing.latestDraft({ threadId })).toEqual(ready);
    const pick = yield* targets;
    expect(pick?.modelId).toBe(ready.modelId);
    expect(pick?.place[12]).toBeCloseTo(0.048);
    world.gate.rebuilt = Effect.succeed(local.result);
    yield* world.editAsUser(threadId, [thickness("15 mm")]);
    const old = yield* drawing
      .withDraft({ threadId }, Stream.make(exact))
      .pipe(Stream.take(1), Stream.runCollect);
    expect(old[0]?.drawing).toBeUndefined();
    expect(yield* drawing.latestDraft({ threadId })).toBeNull();
    expect(yield* targets).toBeNull();
    const { revision } = yield* world.mirror.readDraft({ threadId });
    world.gate.rebuilt = Effect.succeed({ ...local.result, draftRevision: revision });
    expect(yield* drawing.latestDraft({ threadId })).toEqual({ ...first, draftRevision: revision });
    expect((yield* world.assemblies.readModel({ threadId })).modelId).toBe(baseModelId);
    expect(world.onshape.calls).toBe(calls + 2);
  }),
);

live("S1 S2 S6 a part of the draft follows its edits, and comes back with its features", (world) =>
  Effect.gen(function* () {
    const { onshape, robotWhen } = world;
    yield* world.drawAsUser(threadId, bracket);
    const placedId = yield* world.place("Brace", brace);
    const callsBefore = onshape.calls;
    // It was placed before anybody looked, as after a restart.
    const drawing = yield* world.start;
    yield* Effect.forkScoped(Stream.runDrain(drawing.follow({ threadId })));
    const { modelId } = yield* robotWhen(has(placedId));
    const before = yield* world.sizeOf(placedId);

    yield* world.editAsUser(threadId, [thickness("20 mm")]);
    yield* robotWhen((robot) => robot.modelId !== modelId && has(placedId)(robot));
    const after = yield* world.sizeOf(placedId);
    expect(after.map((side, axis) => side - before[axis]!)).toEqual([8, 0, 0]);

    // The draft makes nothing any more. The part keeps its place and has no shape.
    yield* world.editAsUser(
      threadId,
      bracket.map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
    );
    yield* robotWhen(has());
    expect((yield* world.placed.read({ threadId })).parts).toHaveLength(1);
    yield* world.drawAsUser(threadId, bracket);
    yield* robotWhen(has(placedId));
    expect(yield* world.sizeOf(placedId)).toEqual(before);
    expect(onshape.calls).toBe(callsBefore);
  }),
);

live("S4 S5 S8 a copy of the robot's own part follows its syncs, and needs no draft", (world) =>
  Effect.gen(function* () {
    const { onshape, robotWhen } = world;
    yield* world.drawAsUser(threadId, bracket);
    const copy = yield* world.place("Plate", plate());
    // Neither is there, and neither takes the other one away.
    yield* world.place("Ghost", plate("NOBODY"));
    const drawing = yield* world.start;
    yield* Effect.forkScoped(Stream.runDrain(drawing.follow({ threadId })));
    const robot = yield* robotWhen(has(copy));
    expect(robot.missing).toHaveLength(1);
    expect((yield* world.sizeOf(copy)).at(-1)).toBe(200);
    // Nobody asked for the draft's shape.
    expect((yield* world.models.shapesOf(threadId, null)).localRevision).toBeNull();

    onshape.now = id("2");
    onshape.length = 0.3;
    yield* world.assemblies.sync({ threadId });
    // The first file after a sync can still have the copy as it was.
    const longest = world.assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.isLoading === false),
      Stream.mapEffect(() => world.sizeOf(copy)),
      Stream.map((sides) => sides.at(-1)),
      Stream.filter((side) => side !== 200),
      Stream.runHead,
    );
    expect(Option.getOrThrow(yield* longest)).toBe(300);

    // Its Part Studio makes nothing any more, and the shape from before is still stored here.
    onshape.now = id("3");
    onshape.isEmpty = true;
    yield* world.assemblies.sync({ threadId });
    yield* world.assemblies.status({ threadId }).pipe(
      Stream.filter((status) => status?.isLoading === false && !status.robot?.placed.length),
      Stream.runHead,
    );
  }),
);

live("S1 draws once for an agent, with the draft as it is by then", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.start;
    const placedId = yield* world.place("Brace", brace);
    yield* drawing.draw({ threadId });
    expect((yield* world.robotWhen(() => true)).placed).toEqual([]);
    yield* world.drawAsUser(threadId, bracket);
    yield* drawing.draw({ threadId });
    expect(has(placedId)(yield* world.robotWhen(() => true))).toBe(true);
  }),
);

live("S9 a draft without a body has none, whatever Onshape had at the last sync", (world) =>
  Effect.gen(function* () {
    yield* world.drawAsUser(threadId, bracket);
    const placedId = yield* world.place("Brace", brace);
    yield* world.saveSynced(BASE);
    const drawing = yield* world.start;
    const built = { draftRevision: 3, features: [], stop: null, leftOut: [], modelId: null };
    const at = { featureId: BASE, message: "Not here." };
    // This computer cannot build it, so Onshape's last shape is the best there is.
    world.gate.rebuilt = Effect.succeed({ ...built, stop: { reason: "not-supported", ...at } });
    yield* drawing.draw({ threadId });
    expect(has(placedId)(yield* world.robotWhen(() => true))).toBe(true);
    // It can, and with everything suppressed there is no body.
    world.gate.rebuilt = Effect.succeed(built);
    yield* drawing.draw({ threadId });
    expect((yield* world.robotWhen(() => true)).placed).toEqual([]);
  }),
);

live("S12 the bodies of one rebuild are never said to be of a draft that has gone on", (world) =>
  Effect.gen(function* () {
    yield* world.drawAsUser(threadId, bracket);
    const modelId = yield* world.saveSynced(BASE);
    const drawing = yield* world.start;
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const result = { draftRevision, features: [], stop: null, leftOut: [], modelId };
    const bodies = drawing.bodiesIn({ threadId, result });
    expect(yield* bodies).toHaveLength(1);
    yield* world.editAsUser(threadId, [thickness("20 mm")]);
    expect(yield* Effect.flip(bodies)).toMatchObject({ reason: "draft-changed" });
  }),
);

live("S10 an older drawing never ends after a newer one", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.start;
    const placedId = yield* world.place("Plate", plate());
    const [reached, released] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    world.gate.before = () =>
      Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released)));
    const older = yield* Effect.forkChild(drawing.draw({ threadId }));
    yield* Deferred.await(reached);
    const { on, revision } = yield* world.placed.read({ threadId });
    const edits = [{ _tag: "take-back", placedId }] as const;
    yield* world.placed.edit({ threadId, on, revision, edits }, "user");
    const newer = yield* Effect.forkChild(drawing.draw({ threadId }));
    yield* Deferred.succeed(released, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    expect((yield* world.robotWhen(() => true)).placed).toEqual([]);
  }),
);

// Rewriting undo revisions must not make a locally added body vanish from the drawing or Send.
live("sync keeping an unsent bracket redraws it on the robot and can still send it", (world) =>
  Effect.gen(function* () {
    const sizes = bracket.slice(0, 2);
    yield* world.syncFeatures(threadId, sizes);
    yield* world.editAsUser(
      threadId,
      bracket.slice(2).map((feature, i) => ({
        _tag: "add-feature",
        feature,
        afterFeatureId: bracket[i + 1]!.featureId,
      })),
    );
    const placedId = yield* world.place("Brace", brace);
    const list = yield* world.placed.read({ threadId });
    const changed = thickness("20 mm");
    if (changed._tag !== "update-feature") throw new Error("Expected a thickness change");
    yield* world.syncFeatures(threadId, [sizes[0], changed.feature], "keep");
    const drawing = yield* world.start;
    yield* Effect.forkScoped(Stream.runDrain(drawing.follow({ threadId })));
    yield* world.robotWhen(has(placedId));
    expect((yield* world.sizeOf(placedId))[0]).toBe(35); // The boss ends at #thk + 15 mm.
    const sent = yield* world.takeNow(yield* world.startSends, list);
    expect(sent.parts[0]?.part).toEqual(list.parts[0]?.part);
  }),
);

live("B8 a part of the draft follows its feature to the id that a merge gave it", (world) =>
  Effect.gen(function* () {
    const { placed } = world;
    const sends = yield* world.startSends;
    const drawing = yield* world.start;
    yield* world.drawAsUser(threadId, bracket);
    const placedId = yield* world.place("Brace", brace);
    yield* world.place("Second", brace);
    yield* Effect.forkScoped(Stream.runDrain(drawing.follow({ threadId })));
    const { on, revision, parts } = yield* placed.read({ threadId });
    yield* world.robotWhen(has(...parts.map((part) => part.placedId)));
    const since = parts[0]!.part._tag === "draft" ? parts[0]!.part.since : 0;
    const [inOnshape, onOtherBranch] = ["in-onshape", "on-the-other-branch"].map((name) =>
      OnshapeFeatureId.make(name),
    ) as [OnshapeFeatureId, OnshapeFeatureId];
    const makers = Effect.map(world.takeNow(sends, { on, revision }), (taken) =>
      taken.parts.map(({ part }) => part._tag === "draft" && part.madeBy),
    );

    // The sync brings the features with the ids that Onshape gave them, and nobody has noted those yet.
    const synced = bracket.map((feature) =>
      decodeFeature(JSON.stringify(feature).replaceAll(`"${BASE}"`, `"${inOnshape}"`)),
    );
    yield* world.syncFeatures(threadId, synced);
    yield* world.saveSynced(inOnshape);
    yield* world.robotWhen(has());
    // An agent uses the old id again, for another part. It is not the one that was placed.
    const { featureId } = bracket.at(-1)!;
    const other = { ...bracket.find((one) => one.featureId === BASE)!, name: "Other" };
    yield* world.editAsUser(threadId, [
      { _tag: "add-feature", feature: other, afterFeatureId: featureId },
    ]);
    expect(yield* Effect.isFailure(makers)).toBe(true);

    // It was sent twice, on two branches, and one of them was merged. Late, but in time.
    const newIds = [onOtherBranch, inOnshape].map((to) => ({ since, from: BASE, to }));
    yield* sends.rename({ threadId, newIds });
    yield* world.robotWhen(has(...parts.map((part) => part.placedId)));
    expect(yield* makers).toEqual([inOnshape, inOnshape]);
    // The list is the one that the user saw, with the same steps.
    const undone = yield* placed.step({ threadId, on, revision, step: "undo" });
    expect(undone.parts.map((part) => part.placedId)).toEqual([placedId]);
  }),
);

it("S3 numbers the bodies of one feature by where they are, or not at all", () => {
  const feature = OnshapeFeatureId.make("spacers");
  type Spot = readonly [x: number, y: number, z: number];
  /** In millimeters, each with an error of its own, as round sides have it. */
  const numbersIn = (spots: Readonly<Record<string, Spot>>, order: string, error = [0]) => {
    const parts = [...order].map((partId, mesh) => {
      const at = spots[partId]!.map((side) => side / 1_000);
      const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...at, 1];
      return { partId, name: partId, mesh, transform, faceFeatureIds: [[feature]] } as never;
    });
    const meshes = [...order].map((_, at) => {
      const by = (error[at % error.length] ?? 0) / 1_000;
      return { bounds: { min: [by, 0, 0], max: [0.01 + by, 0.01, 0.01] } } as never;
    });
    const bodies = draftBodies({ parts, meshes }, [feature], 1);
    return bodies
      .toSorted((one, other) => one.name.localeCompare(other.name))
      .map(({ part }) => part?.nth ?? null);
  };
  const far = { A: [0, 0, 0], B: [100, 0, 0], C: [100, 0, 200] } as const;
  expect(numbersIn(far, "CAB")).toEqual([0, 1, 2]);
  expect(numbersIn(far, "BCA", [0.2, -0.2])).toEqual([0, 1, 2]);
  // More than round sides ever give, so it is no longer certain.
  expect(numbersIn(far, "BCA", [0.4, -0.4])).toEqual([null, null, null]);
  // Nearly in line along X, where a small error would turn their order around.
  const near = { A: [0, 100, 0], B: [0.8, 0, 0] } as const;
  expect(numbersIn(near, "AB")).toEqual([null, null]);
  expect(numbersIn(near, "BA", [0.4, 0])).toEqual([null, null]);
  const stairs = { A: [0, 100, 0], B: [0.75, 50, 0], C: [1.5, 0, 0] } as const;
  for (const order of ["ABC", "BCA", "CBA"])
    expect(numbersIn(stairs, order)).toEqual([null, null, null]);
  // In line along X, and apart along Y.
  const inLine = { A: [0.3, 100, 0], B: [0, 0, 0] } as const;
  expect(numbersIn(inLine, "AB")).toEqual([1, 0]);
  expect(numbersIn({ A: [0, 0, 0], B: [0, 0, 0] }, "AB")).toEqual([null, null]);
});

live("B5 a send takes nothing from a draft that changed since the click", (world) =>
  Effect.gen(function* () {
    const sends = yield* world.startSends;
    yield* world.drawAsUser(threadId, bracket);
    yield* world.place("Brace", brace);
    const { on, revision } = yield* world.placed.read({ threadId });
    const { revision: draftRevision } = yield* world.mirror.readDraft({ threadId });
    const take = sends.take({ threadId, on, revision, draftRevision });
    expect(yield* take).toMatchObject({ parts: [{ name: "Brace" }], isWhole: true });
    // Onshape's shape of the last sync is all there is, and the draft has changed since.
    yield* world.saveSynced(BASE);
    const stop = { reason: "not-supported", featureId: BASE, message: "Not here." } as const;
    const built = { draftRevision, features: [], stop, leftOut: [], modelId: null };
    world.gate.rebuilt = Effect.succeed(built);
    expect(yield* take).toMatchObject({ parts: [{ name: "Brace" }], isWhole: false });
    world.gate.rebuilt = null;
    yield* world.editAsUser(threadId, [thickness("20 mm")]);
    const refused = yield* Effect.flip(take);
    expect(refused).toMatchObject({ reason: "draft-changed" });
  }),
);

it("B8 an id means the feature that had it when the part was placed, or none", () => {
  const [brace_, first, second] = ["brace", "F1", "F2"].map((name) =>
    OnshapeFeatureId.make(name),
  ) as [OnshapeFeatureId, OnshapeFeatureId, OnshapeFeatureId];
  const placed = (since: number, madeBy = brace_) => ({ ...brace, madeBy, since });
  const newIds = [
    { since: 1, from: brace_, to: first },
    { since: 5, from: brace_, to: second },
  ];
  const nameIn = (part: ReturnType<typeof placed>, since: number, ...ids: (typeof brace_)[]) =>
    asInDraft(part, { since, fromOnshape: new Set(ids) }, newIds)?.madeBy ?? null;
  // Placed in the history that still goes on, whatever has the id in Onshape.
  expect(nameIn(placed(5), 5, first)).toBe(brace_);
  // The same id in two histories, each merged once.
  expect(nameIn(placed(1), 9, first, second)).toBe(first);
  expect(nameIn(placed(5), 9, first, second)).toBe(second);
  // Dropped with the draft, or deleted in Onshape since.
  expect(nameIn(placed(3), 9, first, second)).toBeNull();
  expect(nameIn(placed(1), 9, second)).toBeNull();
  // One that came from Onshape keeps its id.
  expect(nameIn(placed(1, first), 9, first)).toBe(first);
  // Merged twice, it could be either.
  newIds.push({ since: 1, from: brace_, to: second });
  expect(nameIn(placed(1), 9, first, second)).toBeNull();
});

live("B5 B7 B8 a send gets the parts, the bodies they are, and takes them off the list", (world) =>
  Effect.gen(function* () {
    const { onshape, placed } = world;
    const sends = yield* world.startSends;
    const placedId = yield* world.place("Brace", brace);
    const { on, revision } = yield* placed.read({ threadId });
    const take = (revision: number) => world.takeNow(sends, { on, revision });
    const reasonOf = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.map(Effect.flip(effect), (error) => (error as { reason?: string }).reason);
    expect(yield* reasonOf(take(revision - 1))).toBe("places-changed");
    // The draft is still empty.
    expect(yield* reasonOf(take(revision))).toBe("placed-part-gone");
    yield* world.drawAsUser(threadId, bracket);
    const taken = yield* take(revision);
    expect(taken.assembly).toBe("Practice robot");
    expect(taken.robot.pieces.map(({ name }) => name)).toEqual(["Plate <1>"]);
    expect(taken.parts.map((part) => part.placedId)).toEqual([placedId]);
    const [body, ...others] = taken.bodies;
    expect(others).toEqual([]);
    expect(body?.part).toEqual(taken.parts[0]!.part);

    // Onshape's shape of the same draft, whose feature has another id there.
    const [min, max] = [body!.box.min, body!.box.max];
    const size = max.map((side, axis) => side - min[axis]!) as [number, number, number];
    const { faces, edges } = syntheticTessellation([
      { id: "JHD", size, holes: 0, segments: 8, position: [0, 0, 0] },
    ]);
    const madeBy = OnshapeFeatureId.make("in-onshape");
    const all = faces.bodies.flatMap((one) =>
      one.faces.map((face) => [face.id, [madeBy]] as const),
    );
    const model = yield* world.models.save({
      threadId,
      source: { _tag: "batch", batchId: CadBatchId.make("batch") },
      microversionId: OnshapeMicroversionId.make(id("5")),
      facesGlb: syntheticGlb(faces),
      edgesJson: new TextEncoder().encode(JSON.stringify(edges)),
      partColors: new Map(),
      solidParts: new Map(),
      faceFeatureIds: new Map(all),
    });
    const [there] = yield* sends.bodiesIn({ modelId: model!.modelId, buildOrder: [madeBy] });
    expect(there).toMatchObject({ partId: "JHD", part: { madeBy, nth: 0 } });
    const sides = there!.box.max.map((side, axis) => side - there!.box.min[axis]!);
    expect(sides.map((side) => side.toFixed(4))).toEqual(size.map((side) => side.toFixed(4)));

    const { parts } = taken;
    expect(yield* sends.areAsTaken({ threadId, on, parts })).toBe(true);
    const moved = [{ ...parts[0]!, place: parts[0]!.place.with(12, 0.7) }];
    expect(yield* sends.areAsTaken({ threadId, on, parts: moved })).toBe(false);
    // Held to something since, and where it was.
    const { source, partId } = plate();
    const { documentId, elementId, versionId, configuration } = source;
    const hold = { to: "Left", what: { documentId, elementId, versionId, configuration, partId } };
    const held = [{ ...parts[0]!, hold }];
    expect(yield* sends.areAsTaken({ threadId, on, parts: held })).toBe(false);
    // Nor is anything done that rests on it, such as a merge.
    const late = sends.whileAsTaken({ threadId, on, parts: held }, Effect.die("It is held."));
    expect(yield* Effect.flip(late)).toMatchObject({ reason: "places-changed" });
    expect(yield* sends.whileAsTaken({ threadId, on, parts }, Effect.succeed("done"))).toBe("done");

    onshape.now = id("2");

    const synced = yield* Effect.forkChild(
      world.assemblies.status({ threadId }).pipe(
        Stream.filter((status) => status?.ref.microversionId === onshape.now),
        Stream.runHead,
      ),
    );
    yield* sends.settle({ threadId, on, sent: parts });
    expect((yield* placed.read({ threadId })).parts).toEqual([]);
    expect(yield* sends.areAsTaken({ threadId, on, parts })).toBe(false);
    yield* Fiber.join(synced);
  }),
);

live("mate targets follow the selected copy, even when the drawing file has not moved", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.start;
    const placedId = yield* world.place("Brace", plate());
    yield* drawing.draw({ threadId });
    yield* world.robotWhen(has(placedId));
    const calls = world.onshape.calls;
    const targets = (id: string) => drawing.mateTargets({ threadId, id });
    const original = yield* targets("Own");
    expect(original?.targets.filter((one) => one.kind === "flat")).toHaveLength(6);
    const rims = original!.targets.filter((one) => one.kind !== "flat");
    expect(rims.map((one) => one.kind)).toEqual(["hole", "hole"]);
    expect(rims[0]!.radius).toBeCloseTo(0.0125, 7);
    expect(rims.map(({ at }) => at.map((n) => Math.round(n * 1e3)))).toEqual([
      [-20, 5, 5],
      [-20, 5, -5],
    ]);
    // Both rims run in the same direction. The wall determines which way is out.
    expect(rims.map(({ z }) => z[2])).toEqual([expect.closeTo(1), expect.closeTo(-1)]);
    const { on, revision } = yield* world.placed.read({ threadId });
    const place = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0.4, 0, 0, 1];
    yield* world.placed.edit(
      { threadId, on, revision, edits: [{ _tag: "move", placedId, place }] },
      "user",
    );
    const copy = yield* targets(placedId);
    const rim = copy!.targets.find((one) => one.kind === "hole")!;
    expect(rim.at.map((n) => Math.round(n * 1e3))).toEqual([405, 5, 20]);
    expect(rim.z[0]).toBeCloseTo(1, 6);
    const largest = copy!.targets.find((one) => one.kind === "flat")!;
    expect(largest.area).toBeCloseTo(0.01, 7);
    expect(largest.at[0]).toBeCloseTo(0.405, 7);
    expect(largest.z[0]).toBeCloseTo(1, 6);
    expect(yield* targets("Plate <1>")).toBeNull();
    world.gate.isBehind = true;
    expect(yield* targets("Own")).toBeNull();
    world.gate.isBehind = false;
    world.gate.isConfirming = true;
    expect(yield* targets(placedId)).toBeNull();
    expect(world.onshape.calls).toBe(calls);
  }),
);

live(
  "mate targets use the recorded mirror image, skip open fillet arcs and keep both hole ends",
  (world) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      world.onshape.recorded = yield* fs.readFile(
        `${import.meta.dirname}/../models/fixtures/repeated-part.glb`,
      );
      world.onshape.now = id("2");
      yield* world.assemblies.sync({ threadId });
      const drawing = yield* world.start;
      yield* world.robotWhen((robot) => !robot.isUnconfirmed);
      const found = yield* drawing.mateTargets({ threadId, id: "Own" });
      const rims = found!.targets.filter((one) => one.kind !== "flat");
      expect(rims).toHaveLength(2);
      for (const rim of rims) {
        expect(rim.kind).toBe("hole");
        expect(rim.radius).toBeCloseTo(0.0015, 7);
        expect(rim.at[0]).toBeCloseTo(-0.024, 7);
        expect(rim.at[1]).toBeCloseTo(0.008, 7);
        expect(rim.z[2]).toBeCloseTo(rim.at[2]! > 0.003 ? 1 : -1, 6);
      }
    }),
);

live("mate targets distinguish an outer shaft wall from a bore of the same diameter", (world) =>
  Effect.gen(function* () {
    world.onshape.shaft = true;
    world.onshape.now = id("2");
    yield* world.assemblies.sync({ threadId });
    const drawing = yield* world.start;
    yield* world.robotWhen((robot) => !robot.isUnconfirmed);
    const found = yield* drawing.mateTargets({ threadId, id: "Own" });
    expect(found!.targets.map(({ kind }) => kind)).toEqual([
      "shaft",
      "shaft",
      ...Array(6).fill("flat"),
    ]);
  }),
);

live("mate targets never use a previous draft when no panel follows the drawing", (world) =>
  Effect.gen(function* () {
    yield* world.drawAsUser(threadId, bracket);
    const placedId = yield* world.place("Brace", brace);
    const drawing = yield* world.start;
    yield* drawing.draw({ threadId });
    yield* world.robotWhen(has(placedId));
    const query = drawing.mateTargets({ threadId, id: placedId });
    const pictured = drawing.mateTargets({ threadId, id: placedId, forPicture: "moving" });
    const before = yield* query;
    expect((yield* pictured)?.targets).toEqual(before?.targets);
    expect(before?.targets.length).toBeGreaterThan(0);
    yield* world.editAsUser(threadId, [thickness("20 mm")]);
    const after = yield* query;
    expect(after?.targets.length).toBeGreaterThan(0);
    expect(after?.targets).not.toEqual(before?.targets);
    expect(yield* pictured).toBeNull();
    yield* drawing.draw({ threadId });
    const updated = yield* pictured;
    expect(updated?.targets).toEqual(after?.targets);
    expect(updated?.others?.map((one) => one.id)).toEqual(["Own"]);
    yield* world.editAsUser(
      threadId,
      bracket.map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
    );
    expect(yield* query).toBeNull();
  }),
);

live("T5 T6 never says where a piece is from two versions of the robot", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.start;
    const [plate_] = yield* drawing.whereabouts({ threadId, ids: ["Own"] });
    expect(plate_).toMatchObject({ id: "Own" });
    world.gate.isBehind = true;
    expect(yield* drawing.whereabouts({ threadId, ids: ["Own"] })).toEqual([]);
  }),
);

live("T5 never says how large a piece is that Onshape has not confirmed yet", (world) =>
  Effect.gen(function* () {
    const drawing = yield* world.start;
    world.gate.isConfirming = true;
    expect(yield* drawing.whereabouts({ threadId, ids: ["Own"] })).toEqual([]);
    world.gate.isConfirming = false;
    expect(yield* drawing.whereabouts({ threadId, ids: ["Own"] })).toHaveLength(1);
  }),
);

live("B16 a send takes nothing when another robot is opened while it looks", (world) =>
  Effect.gen(function* () {
    let reads = 0;
    const { assemblies } = world;
    const sends = yield* world.startSendsWith({
      ...assemblies,
      read: (input) =>
        Effect.map(assemblies.read(input), (found) => {
          const { assembly } = found;
          const ref = { ...assembly.ref, elementId: OnshapeElementId.make(id("b")) };
          // The second look is the one for the robot itself.
          return (reads += 1) < 1 ? found : { ...found, assembly: { ...assembly, ref } };
        }),
    });
    yield* world.place("Plate", plate());
    const { on, revision } = yield* world.placed.read({ threadId });
    const refused = yield* Effect.flip(world.takeNow(sends, { on, revision }));
    expect(refused).toMatchObject({ reason: "places-changed" });
  }),
);

it.effect("S11 a model file that is cut off is an error, wherever it ends", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${yield* fs.makeTempDirectoryScoped()}/cut.cadm`;
    const whole = Buffer.from("CADM\u0040\0\0\0{");
    for (const length of [0, 4, whole.length]) {
      yield* fs.writeFile(file, whole.subarray(0, length));
      expect(yield* Effect.isFailure(readModelHeader(file))).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("S3 names a body by the earliest feature that made a face of it", () => {
  const [first, second, cut] = ["sketch-1", "sketch-2", "cut"].map((name) =>
    OnshapeFeatureId.make(name),
  ) as [OnshapeFeatureId, OnshapeFeatureId, OnshapeFeatureId];
  let at = 0;
  const body = (partId: string, ...faceFeatureIds: ReadonlyArray<Array<OnshapeFeatureId>>) => {
    const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (at += 1), 0, 0, 1];
    return { partId, name: partId, mesh: 0, transform, faceFeatureIds } as never;
  };
  const meshes = [{ bounds: { min: [0, 0, 0], max: [1, 1, 1] } }] as never;
  const parts = [
    body("B", [cut], [second]),
    body("A", [second, first]),
    body("C", [second]),
    // Nobody knows what made it, or what did is gone from the draft.
    body("?", []),
    body("X", [OnshapeFeatureId.make("gone")]),
  ];
  const names = draftBodies({ parts, meshes }, [first, second, cut], 1).map(({ partId, part }) => [
    partId,
    part?.madeBy,
    part?.nth,
  ]);
  expect(names).toEqual([
    ["B", second, 0],
    ["A", first, 0],
    ["C", second, 1],
    ["?", undefined, undefined],
    ["X", undefined, undefined],
  ]);
});
