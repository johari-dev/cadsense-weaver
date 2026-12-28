import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type CadAssembly,
  CadDrive,
  type CadAssemblyStatus,
  CadRequestError,
  OnshapeFeature,
  OnshapeVersionId,
  EnvironmentId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { McpSchema, McpServer } from "effect/ai";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import bracket from "../../mcp/toolkits/cad/fixtures/bracket.json" with { type: "json" };
import { importParts } from "../../mcp/toolkits/cad/localCopies.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import * as CadPlacedDrawing from "../assembly/CadPlacedDrawing.ts";
import * as CadPlacedParts from "../assembly/CadPlacedParts.ts";
import * as CadLocalRebuilds from "../local/CadLocalRebuilds.ts";
import * as CadMirror from "../mirror/CadMirror.ts";
import * as CadModels from "../models/CadModels.ts";
import { writeModelFile } from "../models/writeModelFile.ts";
import * as CadDrives from "./CadDrives.ts";
import { DriveCheck } from "@t3tools/shared/cadDrive";

// Only the open robot is stood in for. Use the app's MCP registration, caller checks and disk store.
const features = Schema.decodeSync(Schema.Array(OnshapeFeature))(bracket.features);
const decodeFeature = Schema.decodeSync(Schema.fromJsonString(OnshapeFeature));
const mine = ThreadId.make("mine");
const id = (digit: string) => digit.repeat(24);
const ref = {
  documentId: OnshapeDocumentId.make(id("a")),
  elementId: OnshapeElementId.make(id("b")),
  workspaceId: OnshapeWorkspaceId.make(id("c")),
  microversionId: OnshapeMicroversionId.make(id("d")),
};
const assembly: CadAssembly = {
  formatVersion: 1,
  ref,
  name: "Bench",
  sources: [{ ...ref, versionId: null, configuration: "default" }],
  pieces: ["motor", "a", "b"].map((key) => ({
    path: [key],
    name: "Part",
    kind: "part",
    state: "shown",
    isHidden: false,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    shape: { source: 0, partId: key },
  })),
};
const moved = [...assembly.pieces[0]!.transform!];
moved[12] = 0.1;
const movedShaft = {
  ...assembly,
  pieces: assembly.pieces.map((part) =>
    part.path[0] === "a" ? { ...part, transform: moved } : part,
  ),
};
const source = { kind: "assumption", detail: "Routing from the side view" };
const motor = { key: "input", kind: "motor", pieces: ["motor"], source };
const shaft = {
  key: "roller",
  kind: "shaft",
  pieces: ["a"],
  source,
  axis: { direction: [1, 0, 0], atMm: [0, 0, 0], source },
  mass: { kg: 2, source: { kind: "measurement", detail: "Scale" } },
  drive: { from: "input", kind: "crossed_belt", teeth: { driver: 12, driven: 24 }, source },
};
const proposal = { groups: [motor, shaft], omissions: ["Second roller"] };
const clientInfo = { name: "drive-test", version: "1" };
const protocolVersion = "2025-06-18";
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo,
  protocolVersion,
  initializePayload: { protocolVersion, capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const call = (args?: Record<string, unknown>, threadId = mine) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((mcp) =>
      mcp.callTool({
        name:
          args && "proposal" in args
            ? "cad_propose_drive"
            : args && "output" in args
              ? "cad_check_drive"
              : "cad_read_drive",
        arguments: args ?? {},
      }),
    ),
    Effect.provideService(McpInvocationContext, {
      thread: {
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "test",
      },
      environmentId: EnvironmentId.make("test"),
      requestNamespace: "test",
      capabilities: new Set<never>(),
      issuedAt: 1,
    }),
    Effect.provideService(McpSchema.McpServerClient, client),
  );
const invalidParams = Schema.is(McpSchema.InvalidParams);
const decodeStudy = Schema.decodeUnknownEffect(CadDrive.Study);
const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
const read = (args?: Record<string, unknown>, threadId = mine) =>
  call(args, threadId).pipe(Effect.flatMap((result) => decodeStudy(result.structuredContent)));

const setup = Effect.gen(function* () {
  const draft = yield* importParts(new Map([[mine, []]]));
  const world = {
    loading: yield* SubscriptionRef.make(false),
    revision: 1,
    missing: [] as string[],
    onRead: () => {},
    unavailable: () => false,
    brokenDraft: false,
    assembly,
    tab: ref.microversionId as OnshapeMicroversionId | null,
    model: "first",
    drawn: [] as string[],
  };
  const unused = () => Effect.die("Only local reads are allowed");
  const robot = Layer.succeed(CadAssemblies.CadAssemblies)({
    preload: unused,
    open: unused,
    sync: unused,
    readFrom: () =>
      Effect.succeed({
        ref: world.assembly.ref,
        revision: 1,
        askedAt: "2026-01-01T00:00:00.000Z",
        tabs: new Map([[ref.elementId, world.tab]]),
      }),
    learnTabVersions: unused,
    studioFor: unused,
    cancel: unused,
    drawWith: ({ extra }) =>
      Effect.sync(() => {
        world.drawn = extra.pieces.map(({ path }) => path[0]!);
      }),
    readThumbnail: unused,
    readModel: () =>
      Effect.succeed({
        modelId: "bench",
        relativeUrl: "bench",
        byteLength: 1,
        source: { _tag: "assembly" as const },
      }),
    shapeOf: () => Effect.succeed(world.model),
    loadShape: unused,
    readDraftDrawing: unused,
    drawDraft: unused,
    holdDrawing: () => null,
    keepSentDrawing: unused,
    expectShape: unused,
    read: () =>
      Effect.sync(() => {
        world.onRead();
        return { assembly: world.assembly, revision: world.revision };
      }),
    status: () =>
      world.unavailable()
        ? Stream.fail(new CadRequestError({ reason: "no-assembly" }))
        : SubscriptionRef.changes(world.loading).pipe(
            Stream.map((isLoading): CadAssemblyStatus => ({
              ref: world.assembly.ref,
              name: "Bench",
              revision: world.revision,
              url: "local",
              syncedAt: "2026-01-01T00:00:00.000Z",
              shapes: world.assembly.sources.map(() => "ready"),
              isDrawingBroken: false,
              isLoading,
              stoppedBy: null,
              robot:
                !world.assembly.pieces.length && !world.drawn.length
                  ? null
                  : {
                      revision: world.revision,
                      modelId: "bench",
                      isWhole: true,
                      placed: world.drawn.map((placedId) => ({
                        placedId,
                        own: assembly.pieces[0]!.transform!,
                      })),
                      missing: world.missing,
                    },
            })),
          ),
  });
  const app = McpHttpServer.layerCadDriveToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(CadDrives.layer),
    Layer.provide(CadPlacedDrawing.layer),
    Layer.provideMerge(CadPlacedParts.layer),
    Layer.provide(robot),
    Layer.provide(CadLocalRebuilds.layer),
    Layer.provide(
      Layer.succeed(CadMirror.CadMirror)({
        ...draft.mirror,
        readDraft: (input) =>
          world.brokenDraft
            ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
            : draft.mirror.readDraft(input),
      }),
    ),
    Layer.provide(CadModels.layer),
    Layer.provide(AssetSigner.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(liveThreadsLayer),
  );
  return { world, draft, start: Layer.build(Layer.fresh(app)) };
});
const base = ServerConfig.layerTest(process.cwd(), { prefix: "cad-drive-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.effect("keeps confirmation separate from a corrected proposal even after restart", () =>
  Effect.gen(function* () {
    const { start, world } = yield* setup;
    const app = yield* start;
    const empty = yield* read().pipe(Effect.provide(app));
    expect(empty.state).toBe("empty");
    const saved = yield* read({ revision: empty.revision, proposal }).pipe(Effect.provide(app));
    expect(saved.state).toBe("proposed");
    expect(saved.proposal).toEqual(proposal);
    expect(JSON.stringify(saved)).not.toMatch(/confirm/iu);
    // An agent can describe an assumption as confirmed in text. It cannot set the server's flag.
    const rejected = yield* Effect.flip(
      call({ revision: saved.revision, proposal, confirmed: true }).pipe(Effect.provide(app)),
    );
    expect(rejected).toBeInstanceOf(McpSchema.InvalidParams);
    const approve = (revision: string) =>
      CadDrives.CadDrives.pipe(
        Effect.flatMap((drives) => drives.accept({ threadId: mine, revision })),
        Effect.provide(app),
      );
    yield* Effect.flip(approve(empty.revision));
    const accepted = yield* approve(saved.revision);
    const restarted = yield* start;
    const current = yield* read().pipe(Effect.provide(restarted));
    expect(current).toEqual(accepted);
    expect(current.state).toBe("confirmed");
    expect(
      (yield* read(undefined, ThreadId.make("other")).pipe(Effect.provide(restarted))).state,
    ).toBe("empty");
    const corrected = {
      ...proposal,
      groups: [motor, { ...shaft, drive: { ...shaft.drive, kind: "open_belt" } }],
    };
    // A proposal made with a moved shaft stays in history when the shaft returns.
    world.assembly = movedShaft;
    const partial = yield* read().pipe(Effect.provide(restarted));
    yield* read({ revision: partial.revision, proposal: corrected }).pipe(
      Effect.provide(restarted),
    );
    world.assembly = assembly;
    const restored = yield* read().pipe(Effect.provide(restarted));
    expect(restored).toMatchObject({
      state: "stale",
      confirmed: proposal,
      proposal: null,
      history: { proposal: corrected, confirmed: null },
    });
    yield* Effect.flip(approve(restored.revision));
    const edit = { revision: restored.revision, proposal: corrected };
    const results = yield* Effect.all([call(edit), call(edit)], { concurrency: 2 }).pipe(
      Effect.provide(restarted),
    );
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    const changed = yield* read().pipe(Effect.provide(restarted));
    expect(changed.state).toBe("proposed");
    expect(changed.confirmed).toEqual(proposal);
    expect(changed.proposal).toEqual(corrected);
    world.revision++;
    world.model = "new";
    const stale = yield* read().pipe(Effect.provide(restarted));
    expect(stale).toMatchObject({ state: "stale", proposal: null, confirmed: null });
    expect(
      (yield* call({ ...edit, revision: changed.revision }).pipe(Effect.provide(restarted)))
        .isError,
    ).toBe(true);
    expect(stale.history).toEqual({ proposal: corrected, confirmed: proposal });
    yield* Effect.flip(approve(stale.revision));
    const replacement = yield* read({ revision: stale.revision, proposal: corrected }).pipe(
      Effect.provide(restarted),
    );
    expect(replacement).toMatchObject({
      state: "proposed",
      confirmed: null,
      history: { confirmed: proposal, proposal: null },
    });
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect(
  "rejects bad references and contradictory paths, and never overwrites unreadable work",
  () =>
    Effect.gen(function* () {
      const { start, world } = yield* setup;
      const app = yield* start;
      const { revision } = yield* read().pipe(Effect.provide(app));
      for (const invalid of [
        { ...motor, key: "second", pieces: ["b"], motor: { facing: ["along"], source } },
        { key: "frame", kind: "fixed", carriedBy: "input", pieces: ["b"], source },
        {
          key: "slide",
          kind: "slide",
          pieces: ["b"],
          source,
          limits: { unit: "mm", min: 0, max: 1, source },
        },
        { ...shaft, pieces: ["motor"] },
        { ...shaft, pieces: ["absent"] },
        { ...shaft, key: "input" },
        { ...shaft, carriedBy: "roller" },
        { ...shaft, drive: { ...shaft.drive, from: "roller" } },
        { ...shaft, drive: { ...shaft.drive, from: "missing" } },
        { ...shaft, axis: { ...shaft.axis, direction: [0, 0, 0] } },
        { ...shaft, limits: { unit: "mm", min: 1, max: 2, source } },
      ]) {
        const result = yield* call({
          revision,
          proposal: { ...proposal, groups: [motor, invalid] },
        }).pipe(
          Effect.provide(app),
          Effect.match({
            onFailure: invalidParams,
            onSuccess: (answer) => answer.isError,
          }),
        );
        expect(result).toBe(true);
      }
      expect((yield* read().pipe(Effect.provide(app))).revision).toBe(revision);
      let reads = 0;
      world.onRead = () => {
        if (++reads === 2) world.revision++;
      };
      expect((yield* call({ revision, proposal }).pipe(Effect.provide(app))).isError).toBe(true);
      const next = yield* read().pipe(Effect.provide(app));
      const saved = yield* read({ revision: next.revision, proposal }).pipe(Effect.provide(app));
      world.missing = ["local-part"];
      expect(yield* read().pipe(Effect.provide(app))).toEqual(saved);
      world.missing = ["a"];
      expect((yield* read().pipe(Effect.provide(app))).state).toBe("stale");
      const fs = yield* FileSystem.FileSystem;
      const folder = (yield* ServerConfig.ServerConfig).stateDir + "/cad-assemblies/drives";
      const file = folder + "/" + (yield* fs.readDirectory(folder))[0];
      yield* fs.writeFileString(file, "{");
      expect(
        (yield* call({ revision: saved.revision, proposal }).pipe(Effect.provide(app))).isError,
      ).toBe(true);
      expect(yield* fs.readFileString(file)).toBe("{");
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("preserves only supported claims after a sync, drive edit or carrier move", () =>
  Effect.gen(function* () {
    const { world, start } = yield* setup;
    const app = yield* start;
    const drives = Context.get(app, CadDrives.CadDrives);
    const inspect = (args?: Record<string, unknown>) => read(args).pipe(Effect.provide(app));
    const carried = { key: "tip", kind: "shaft", pieces: ["b"], source, carriedBy: "roller" };
    const full = { ...proposal, groups: [motor, shaft, carried] };
    const saved = yield* inspect({ revision: (yield* inspect()).revision, proposal: full });
    const accepted = yield* drives.accept({ threadId: mine, revision: saved.revision });
    const newer = OnshapeMicroversionId.make(id("e"));
    world.revision++;
    world.assembly = {
      ...assembly,
      ref: { ...ref, microversionId: newer },
      sources: [{ ...assembly.sources[0]!, microversionId: newer }],
    };
    const synced = yield* inspect();
    expect(synced.state).toBe("confirmed");
    expect(synced.revision).not.toBe(accepted.revision);
    expect(
      (yield* call({ revision: accepted.revision, proposal: full }).pipe(Effect.provide(app)))
        .isError,
    ).toBe(true);
    world.tab = newer;
    expect((yield* inspect()).state).toBe("stale");
    world.tab = null;
    expect((yield* inspect()).state).toBe("stale");
    world.tab = ref.microversionId;
    world.model = "other";
    expect((yield* inspect()).state).toBe("stale");
    world.model = "first";
    world.assembly = movedShaft;
    const movedStudy = yield* inspect();
    expect(movedStudy.review).toMatchObject({ confirmed: ["input"], reinspect: ["roller", "tip"] });
    expect(movedStudy.confirmed).toBeNull();
    const corrected = yield* inspect({ revision: movedStudy.revision, proposal: full });
    expect(corrected.review).toMatchObject({
      confirmed: ["input"],
      unconfirmed: ["roller", "tip"],
      reinspect: [],
    });
    world.assembly = assembly;
    const change = { ...motor, source: { ...source, detail: "Different evidence" } };
    const updated = yield* inspect({
      revision: (yield* inspect()).revision,
      proposal: { ...full, groups: [change, shaft, carried] },
    });
    expect(updated.review).toMatchObject({
      confirmed: [],
      unconfirmed: ["input", "roller", "tip"],
    });
    const shorter = yield* inspect({
      revision: updated.revision,
      proposal: { ...proposal, omissions: [] },
    });
    expect(shorter.review).toMatchObject({
      confirmed: ["input", "roller"],
      removed: ["tip"],
      omissionsChanged: true,
    });
    expect(shorter.unlistedParts).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.live("checks a local-only robot against the actual draft rebuild and placement store", () =>
  Effect.gen(function* () {
    const { world, start, draft } = yield* setup;
    world.assembly = { ...assembly, sources: [], pieces: [] };
    const app = yield* start;
    const places = Context.get(app, CadPlacedParts.CadPlacedParts);
    const drives = Context.get(app, CadDrives.CadDrives);
    const thread = { threadId: mine };
    const madeBy = features.find((f) => f.featureType === "extrude")!.featureId;
    yield* draft.drawAsUser(mine, features);
    const since = (yield* draft.mirror.readDraft(thread)).historySince;
    const known = {
      _tag: "known",
      source: { ...assembly.sources[0]!, versionId: OnshapeVersionId.make(id("1")) },
      partId: "stock",
    } as const;
    const place = assembly.pieces[0]!.transform!;
    const { on, revision } = yield* places.read(thread);
    const list = yield* places.edit(
      {
        ...thread,
        on,
        revision,
        edits: [
          { _tag: "place", part: known, name: "Motor", place },
          { _tag: "place", part: { _tag: "draft", since, nth: 0, madeBy }, name: "Arm", place },
          ...Array.from({ length: 58 }, () => ({
            _tag: "place" as const,
            part: known,
            name: "Spare",
            place,
          })),
          { _tag: "place", part: known, name: "Second motor", place },
        ],
      },
      "user",
    );
    const [input, output, spare] = list.parts.map((one) => one.placedId);
    const local = {
      ...proposal,
      groups: [
        { ...motor, pieces: [input] },
        { ...shaft, pieces: [output] },
      ],
    };
    const inspect = (args?: Record<string, unknown>) => read(args).pipe(Effect.provide(app));
    const before = draft.calls.length;
    const first = yield* inspect();
    expect(first.local?.nextCursor).toBe(60);
    const last = yield* inspect({ localCursor: first.local?.nextCursor });
    expect(last.revision).toBe(first.revision);
    expect(last.local).toMatchObject({
      parts: [{ name: "Second motor", available: true }],
      nextCursor: null,
    });
    expect([...(first.local?.parts ?? []), ...(last.local?.parts ?? [])].map((p) => p.id)).toEqual(
      list.parts.map((p) => p.placedId),
    );
    const pending = yield* inspect({ revision: last.revision, proposal: local });
    const accepted = yield* drives.accept({ ...thread, revision: pending.revision });
    expect(accepted.state).toBe("confirmed");
    expect(accepted.unlistedParts).toBe(59);
    world.brokenDraft = true;
    const broken = yield* inspect();
    expect(broken.review).toMatchObject({ confirmed: ["input"], reinspect: ["roller"] });
    expect(broken.local?.parts[1]).toMatchObject({ id: output, available: false });
    world.brokenDraft = false;
    expect((yield* inspect()).state).toBe("confirmed");
    const movedSpare = yield* places.edit(
      {
        ...thread,
        on,
        revision: list.revision,
        edits: [{ _tag: "move", placedId: spare!, place: moved }],
      },
      "user",
    );
    const kept = yield* inspect();
    expect(kept.state).toBe("confirmed");
    expect(kept.revision).not.toBe(accepted.revision);
    const variable = features.find((f) => f.name.includes("thk"))!;
    const feature = decodeFeature(JSON.stringify(variable).replace('"12 mm"', '"20 mm"'));
    yield* draft.editAsUser(mine, [{ _tag: "update-feature", feature }]);
    expect(
      (yield* call({ revision: kept.revision, proposal: local }).pipe(Effect.provide(app))).isError,
    ).toBe(true);
    const changed = yield* inspect();
    expect(changed.review).toMatchObject({ confirmed: ["input"], reinspect: ["roller"] });
    yield* places.edit(
      {
        ...thread,
        on,
        revision: movedSpare.revision,
        edits: [{ _tag: "move", placedId: input!, place: moved }],
      },
      "user",
    );
    expect((yield* inspect()).review.reinspect).toEqual(["input", "roller"]);
    yield* draft.editAsUser(
      mine,
      features.map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
    );
    expect(
      (yield* call({ revision: (yield* inspect()).revision, proposal: local }).pipe(
        Effect.provide(app),
      )).isError,
    ).toBe(true);
    expect(draft.calls).toHaveLength(before);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("says that the proposal was saved when the robot becomes unavailable after writing", () =>
  Effect.gen(function* () {
    const { world, start } = yield* setup;
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    let checks = 0;
    // First snapshot, before writing, then after the atomic rename.
    world.unavailable = () => ++checks === 3;
    const result = yield* call({ revision, proposal }).pipe(Effect.provide(app));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("The drive study was saved");
    expect((yield* read().pipe(Effect.provide(app))).proposal).toEqual(proposal);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

const decodedCheck = Schema.decodeUnknownEffect(DriveCheck);
const check = (args: Record<string, unknown>) =>
  call(args).pipe(Effect.flatMap((result) => decodedCheck(result.structuredContent)));
const assumed = { kind: "assumption", detail: "Synthetic bench test" };
const mode = { value: "standard", source: assumed };
const bank = {
  ...motor,
  axis: shaft.axis,
  motor: { model: "Kraken X60", facing: ["along"], source: assumed },
};
const goal = { speed: 1500, unit: "rpm", source: assumed };
const load = { resistance: 7.09, unit: "N m", source: assumed };
const efficiency = { value: 1, source: assumed };
const limit = (amps: number) => ({ amps, source: assumed });

it.effect(
  "checks a tentative belt path, keeps unknowns and refuses results from another revision",
  () =>
    Effect.gen(function* () {
      const { start, world } = yield* setup;
      const app = yield* start;
      const inspect = (args?: Record<string, unknown>) => read(args).pipe(Effect.provide(app));
      const save = Effect.fn("test.saveDrive")(function* (groups: readonly unknown[]) {
        const { revision } = yield* inspect();
        return yield* inspect({ revision, proposal: { groups, omissions: [] } });
      });
      const run = (args: Record<string, unknown>) => check(args).pipe(Effect.provide(app));
      const initial = yield* save([motor, shaft]);
      const args = { output: "roller", revision: initial.revision };
      const unknown = yield* run(args);
      expect(unknown).toMatchObject({
        basis: "proposed",
        motorRatio: { magnitude: 0.5, sense: null },
        unloadedSpeed: null,
        secondsToSpeed: null,
      });
      expect(unknown.unknowns.length).toBeGreaterThan(0);
      const opposed = {
        ...shaft,
        axis: { ...shaft.axis, direction: [-2, 0, 0] },
        drive: { ...shaft.drive, kind: "open_belt", teeth: { driver: 30, driven: 24 } },
      };
      const third = {
        ...shaft,
        key: "third",
        pieces: ["b"],
        drive: {
          ...shaft.drive,
          kind: "open_belt",
          from: "roller",
          teeth: { driver: 15, driven: 36 },
        },
      };
      const next = yield* save([bank, opposed, third]);
      expect((yield* call(args).pipe(Effect.provide(app))).isError).toBe(true);
      const fresh = { ...args, mode, revision: next.revision };
      const first = yield* run({ ...fresh, goal: { ...goal, speed: 8000 } });
      expect(first).toMatchObject({
        unloadedSpeed: 7500,
        speedUnit: "rpm",
        motorRatio: { magnitude: 1.25, sense: "negative" },
        table: { freeRpm: 6000 },
      });
      expect(first.ruledOut).toHaveLength(1);
      expect(first.path[1]!.drive?.source).toEqual(source);
      const final = yield* run({ ...fresh, output: "third" });
      expect(final.steps.map((s) => s.sense)).toEqual(["negative", "negative"]);
      expect(final.motorRatio?.sense).toBe("positive");
      expect(final.unloadedSpeed).toBeCloseTo(3125);
      expect(final.input.mode?.source).toEqual(assumed);
      expect((yield* inspect()).revision).toBe(next.revision);
      expect((yield* run({ ...args, revision: next.revision })).unloadedSpeed).toBeNull();
      expect(
        (yield* call({ ...fresh, goal: { ...goal, unit: "mm/s" } }).pipe(Effect.provide(app)))
          .isError,
      ).toBe(true);
      world.assembly = movedShaft;
      const stale = yield* inspect();
      expect(
        (yield* call({ ...fresh, revision: stale.revision }).pipe(Effect.provide(app))).isError,
      ).toBe(true);
      const skew = yield* save([bank, { ...shaft, axis: { ...shaft.axis, direction: [0, 0, 1] } }]);
      expect((yield* run({ ...fresh, revision: skew.revision })).unloadedSpeed).toBeNull();
      const { drive: _drive, ...freeShaft } = shaft;
      const disconnected = yield* save([freeShaft]);
      expect((yield* run({ ...fresh, revision: disconnected.revision })).motorRatio).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("separates motor current, load margin and time to speed on the actual tool", () =>
  Effect.gen(function* () {
    const { start } = yield* setup;
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    const pair = {
      ...bank,
      pieces: ["motor", "b"],
      motor: { ...bank.motor, facing: ["along", "against"] },
    };
    const pending = yield* read({
      revision,
      proposal: { ...proposal, groups: [pair, shaft] },
    }).pipe(Effect.provide(app));
    const saved = yield* Context.get(app, CadDrives.CadDrives).accept({
      threadId: mine,
      revision: pending.revision,
    });
    const run = (request: Record<string, unknown>) => check(request).pipe(Effect.provide(app));
    const args = { revision: saved.revision, output: "roller", mode };
    const full = { ...goal, load, efficiency, statorLimit: limit(60) };
    const under = yield* run({ ...args, goal: full });
    expect(under).toMatchObject({
      basis: "confirmed",
      motorRatio: { magnitude: 0.5, sense: "negative" },
      requiredMotorRpm: 3000,
      requiredStatorA: 93,
      secondsToSpeed: null,
    });
    expect(under.ruledOut.join(" ")).toContain("current");
    expect(under.notes.join(" ")).toContain("polarity");
    expect((yield* run({ ...args, goal: { ...goal, load } })).requiredStatorA).toBeNull();
    const direct = { ...args, output: "input" };
    const one = yield* read({
      revision: saved.revision,
      proposal: { ...proposal, groups: [bank] },
    }).pipe(Effect.provide(app));
    const speedCheck = (speed: number, amps: number) =>
      run({
        ...direct,
        revision: one.revision,
        goal: {
          ...goal,
          speed,
          efficiency,
          statorLimit: limit(amps),
          load: { ...load, resistance: 0 },
          inertia: { unit: "kg m^2", value: 7.09 / (200 * Math.PI), source: assumed },
        },
      });
    expect((yield* speedCheck(3000, 366)).secondsToSpeed).toBeCloseTo(Math.log(2), 8);
    expect((yield* speedCheck(4500, 184)).secondsToSpeed).toBeCloseTo(1 + Math.log(2), 8);
    expect((yield* speedCheck(6000, 366)).secondsToSpeed).toBeNull();
    expect((yield* speedCheck(1500, 1)).ruledOut.length).toBeGreaterThan(0);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("reports a drawn gap, warns about a closer box and never infers a stroke", () =>
  Effect.gen(function* () {
    const { start, world } = yield* setup;
    const fs = yield* FileSystem.FileSystem;
    const dir = (yield* ServerConfig.ServerConfig).stateDir + "/cad-models";
    yield* fs.makeDirectory(dir, { recursive: true });
    // The real drawing reader and box transforms, with only the three extents that matter here.
    const body = (id: string, name: string, z: number, top: number) => ({
      id,
      name,
      positions: [0, 0, z, 0.02, 0, z, 0, 0.02, top],
      indices: [0, 1, 2],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
      faces: [{ id, color: [255, 255, 255, 255] as const }],
      faceVertexEnds: [3],
      faceEnds: [3],
    });
    const parts = [
      body("a", "Pad", 0.0539, 0.0661),
      body("b", "Tube", 0.322, 0.7),
      body("motor", "Bearing block", 0.2966, 0.3474),
    ];
    world.assembly = {
      ...assembly,
      pieces: assembly.pieces.map((p) => ({
        ...p,
        name: parts.find((x) => x.id === p.path[0])!.name,
      })),
    };
    const file = dir + "/bench.cadm";
    const write = (items: typeof parts) =>
      fs.writeFile(
        file,
        writeModelFile(items, new Map(), {
          partColors: {},
          solidParts: {},
          faceFeatureIds: {},
        }),
      );
    yield* write(parts);
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    const slide = {
      key: "stage",
      kind: "slide",
      pieces: ["b", "motor"],
      source,
      axis: { ...shaft.axis, direction: [0, 0, 1] },
    };
    const save = (more: object) => ({
      revision,
      proposal: { groups: [{ ...slide, ...more }], omissions: [] },
    });
    const tube = { from: "b", to: "a" };
    const block = { from: "motor", to: "a" };
    for (const bad of [
      { limits: { unit: "mm", min: -768, max: 510, source } },
      { gaps: [{ ...tube, boxGapMm: 1278 }] },
      { gaps: [{ from: "a", to: "b" }] },
      { gaps: [{ ...tube, to: "motor" }] },
      { gaps: [{ ...tube, to: "missing" }] },
    ]) {
      expect(
        yield* call(save(bad)).pipe(
          Effect.provide(app),
          Effect.match({
            onFailure: invalidParams,
            onSuccess: (answer) => answer.isError,
          }),
        ),
      ).toBe(true);
    }
    const request = save({ gaps: [tube, block] });
    yield* write(parts.slice(0, 2));
    expect((yield* call(request).pipe(Effect.provide(app))).isError).toBe(true);
    yield* write(parts);
    const saved = yield* read(request).pipe(Effect.provide(app));
    expect(saved.gaps).toMatchObject([
      {
        group: "stage",
        from: { id: "b", name: "Tube" },
        to: { id: "a", name: "Pad" },
        boxGapMm: 255.9,
        closerBox: { id: "motor", name: "Bearing block" },
      },
      { group: "stage", boxGapMm: 230.5, closerBox: null },
    ]);
    expect(saved.notes.join(" ")).toContain("Usable stroke is unknown");
    expect(JSON.stringify(saved)).not.toMatch(/confirm|1278/iu);
    const restarted = yield* start;
    expect(yield* read().pipe(Effect.provide(restarted))).toEqual(saved);
    const args = { revision: saved.revision, output: "stage" };
    const result = yield* check(args).pipe(Effect.provide(restarted));
    expect(result.gaps).toEqual(saved.gaps);
    expect(result.unknowns.join(" ")).toContain("Usable stroke is unknown");
    expect(result.notes.join(" ")).toMatch(
      /describe their directions\. Any effect on what they touch requires an explicit assumption about grip and slip/u,
    );
    expect(JSON.stringify(result)).not.toMatch(/confirm|1278/iu);
    // Overlapping boxes give no usable distance and never establish contact.
    const overlap = yield* read({
      revision: saved.revision,
      proposal: {
        groups: [{ ...slide, pieces: ["b"], gaps: [{ from: "b", to: "motor" }] }],
        omissions: [],
      },
    }).pipe(Effect.provide(restarted));
    expect(overlap.gaps[0]?.boxGapMm).toBeNull();
    const again = yield* read({ ...request, revision: overlap.revision }).pipe(
      Effect.provide(restarted),
    );
    world.assembly = movedShaft;
    const stale = yield* read().pipe(Effect.provide(restarted));
    expect(stale.review.reinspect).toEqual(["stage"]);
    expect(stale.state).toBe("stale");
    expect(stale.gaps).toEqual([]);
    expect(
      (yield* call({ ...args, revision: again.revision }).pipe(Effect.provide(restarted))).isError,
    ).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("keeps earlier ranges on disk without offering them as current drive evidence", () =>
  Effect.gen(function* () {
    const { start } = yield* setup;
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    const pending = yield* read({ revision, proposal }).pipe(Effect.provide(app));
    const accepted = yield* Context.get(app, CadDrives.CadDrives).accept({
      threadId: mine,
      revision: pending.revision,
    });
    yield* read({ revision: accepted.revision, proposal }).pipe(Effect.provide(app));
    const fs = yield* FileSystem.FileSystem;
    const folder = (yield* ServerConfig.ServerConfig).stateDir + "/cad-assemblies/drives";
    const file = folder + "/" + (yield* fs.readDirectory(folder))[0];
    const record = yield* fs.readFileString(file);
    for (const source of [assumed, { ...assumed, kind: "cad" }]) {
      // These records have the correct original fingerprint, even with the old assumption source.
      const limits = { unit: "deg", min: 0, max: 90, source };
      const old = record
        .replace('"formatVersion":3', '"formatVersion":2')
        .replaceAll('"key":"roller"', '"key":"roller","limits":' + JSON.stringify(limits));
      yield* fs.writeFileString(file, old);
      const restarted = yield* start;
      const stale = yield* read().pipe(Effect.provide(restarted));
      expect(stale.state).toBe("stale");
      expect(stale.review.reinspect).toEqual(["roller"]);
      expect(stale.history?.proposal?.groups[1]?.key).toBe("roller");
      expect(JSON.stringify(stale)).not.toContain('"limits"');
      expect(
        (yield* call({ revision: stale.revision, output: "roller" }).pipe(
          Effect.provide(restarted),
        )).isError,
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          Context.get(restarted, CadDrives.CadDrives).accept({
            threadId: mine,
            revision: stale.revision,
          }),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(file)).toBe(old);
      const corrected = yield* read({ revision: stale.revision, proposal }).pipe(
        Effect.provide(restarted),
      );
      const confirm = yield* Context.get(restarted, CadDrives.CadDrives).accept({
        threadId: mine,
        revision: corrected.revision,
      });
      const reopened = yield* read().pipe(Effect.provide(yield* start));
      expect(reopened).toEqual(confirm);
      expect(reopened.confirmed).toEqual(proposal);
      expect(reopened.history).toBeNull();
      expect(JSON.stringify(reopened)).not.toContain('"limits"');
      const original = { proposal: { ...proposal, groups: [motor, { ...shaft, limits }] } };
      expect(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRecord))).toMatchObject({
        retired: { pending: original, accepted: original },
      });
      expect(stale.notes.join(" ")).toMatch(/older ranges/iu);
    }
    yield* fs.writeFileString(file, record.replace('"formatVersion":3', '"formatVersion":2'));
    expect((yield* read().pipe(Effect.provide(app))).proposal).toEqual(pending.proposal);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("composes slide ratios and checks force while usable stroke stays unknown", () =>
  Effect.gen(function* () {
    const { start } = yield* setup;
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    const slide = {
      key: "stage",
      pieces: ["a"],
      kind: "slide",
      axis: shaft.axis,
      source,
      drive: {
        from: "input",
        kind: "other",
        unit: "mm/rev",
        magnitude: 12.5,
        sense: "negative",
        source,
      },
    };
    const carriage = {
      ...slide,
      key: "carriage",
      pieces: ["b"],
      carriedBy: "stage",
      drive: { ...slide.drive, from: "stage", unit: "mm/mm", magnitude: 3, sense: "positive" },
    };
    const pending = yield* read({
      revision,
      proposal: { ...proposal, groups: [bank, slide, carriage] },
    }).pipe(Effect.provide(app));
    const args = { revision: pending.revision, mode, output: "carriage" };
    const lift = yield* check(args).pipe(Effect.provide(app));
    expect(lift).toMatchObject({
      unloadedSpeed: 3750,
      speedUnit: "mm/s",
      motorRatio: { magnitude: 37.5, sense: "negative", unit: "mm/rev" },
      gaps: [],
    });
    expect(lift.unknowns.join(" ")).toContain("Usable stroke is unknown");
    const retired = yield* call({
      ...args,
      goal: {
        source: assumed,
        speed: 100,
        unit: "mm/s",
        travel: { distance: 1278, unit: "mm", source: assumed },
      },
    }).pipe(
      Effect.provide(app),
      Effect.match({ onFailure: invalidParams, onSuccess: (answer) => answer.isError }),
    );
    expect(retired).toBe(true);
    const loaded = yield* check({
      ...args,
      goal: {
        source: assumed,
        speed: 3750,
        unit: "mm/s",
        load: { unit: "N", resistance: 20, source: assumed },
        efficiency,
      },
    }).pipe(Effect.provide(app));
    expect(loaded.ruledOut.length).toBeGreaterThan(0);
    expect(loaded.secondsToSpeed).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("distinguishes exact speed and starting current limits from rounding errors", () =>
  Effect.gen(function* () {
    const { start } = yield* setup;
    const app = yield* start;
    const pulley = (driver: number, driven: number) => ({
      ...shaft,
      drive: { ...shaft.drive, teeth: { driver, driven } },
    });
    const end = {
      ...shaft,
      pieces: ["b"],
      key: "end",
      drive: { ...pulley(18, 24).drive, from: "roller" },
    };
    const inspect = (args?: Record<string, unknown>) => read(args).pipe(Effect.provide(app));
    const pair = yield* inspect({
      revision: (yield* inspect()).revision,
      proposal: { groups: [bank, pulley(12, 40), end], omissions: [] },
    });
    const speed = (rpm: number) =>
      check({
        revision: pair.revision,
        mode,
        output: "end",
        goal: { ...goal, speed: rpm },
      }).pipe(Effect.provide(app));
    expect((yield* speed(1350.01)).ruledOut).toHaveLength(1);
    expect.soft((yield* speed(1350)).ruledOut).toEqual([]);
    const single = yield* inspect({
      revision: pair.revision,
      proposal: { groups: [bank, pulley(12, 14)], omissions: [] },
    });
    const current = yield* check({
      revision: single.revision,
      mode,
      output: "roller",
      goal: {
        ...goal,
        efficiency,
        statorLimit: limit(3),
        load: { ...load, resistance: (7.09 * 14) / (12 * 364) },
        inertia: { value: 1, unit: "kg m^2", source },
      },
    }).pipe(Effect.provide(app));
    expect(current.requiredStatorA).toBeCloseTo(3);
    expect(current.secondsToSpeed).toBeNull();
    expect(current.ruledOut.join(" ")).toContain("starting margin");
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect("names other driven branches and requires their loads before predicting time", () =>
  Effect.gen(function* () {
    const { start } = yield* setup;
    const app = yield* start;
    const { revision } = yield* read().pipe(Effect.provide(app));
    const second = { ...shaft, key: "second", pieces: ["b"] };
    const study = yield* read({
      revision,
      proposal: { groups: [second, bank, shaft], omissions: [] },
    }).pipe(Effect.provide(app));
    const run = (extra: Record<string, unknown>) =>
      check({
        revision: study.revision,
        output: "roller",
        mode,
        goal: {
          ...goal,
          efficiency,
          statorLimit: limit(184),
          load: { ...load, resistance: 1 },
          inertia: { value: 1, unit: "kg m^2", source },
          ...extra,
        },
      }).pipe(Effect.provide(app));
    const partial = yield* run({});
    expect(partial.unknowns.join(" ")).toContain("second");
    expect(partial.secondsToSpeed).toBeNull();
    expect(partial.requiredStatorA).toBeNull();
    const complete = yield* run({ includesBranches: true });
    expect(complete.notes.join(" ")).toContain("second");
    expect(complete.secondsToSpeed).toBeGreaterThan(0);
  }).pipe(Effect.scoped, Effect.provide(base)),
);

it.effect(
  "shows only the open drawing's drive and the last successful check of that revision",
  () =>
    Effect.gen(function* () {
      const { start, world } = yield* setup;
      const app = yield* start;
      const drives = Context.get(app, CadDrives.CadDrives);
      const { microversionId: _, ...on } = ref;
      const drawing = {
        on,
        assemblyRevision: 1,
        modelId: "bench",
        placingRevision: 0,
        draftRevision: null,
      };
      const panel = (view = drawing, threadId = mine) => drives.watch({ threadId, drawing: view });
      const first = (stream: ReturnType<typeof panel>) =>
        stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow));

      world.onRead = () => {
        throw Error("No study to inspect");
      };
      expect(yield* first(panel())).toBeNull();
      world.onRead = () => {};
      const { revision } = yield* read().pipe(Effect.provide(app));
      const proposed = { groups: [bank, shaft], omissions: [] };
      const pending = yield* read({ revision, proposal: proposed }).pipe(Effect.provide(app));
      expect(yield* first(panel({ ...drawing, modelId: "older" }))).toBeNull();
      expect(yield* first(panel({ ...drawing, placingRevision: 1 }))).toBeNull();
      expect(yield* first(panel({ ...drawing, assemblyRevision: 2 }))).toBeNull();
      expect(yield* first(panel(undefined, ThreadId.make("other")))).toBeNull();
      // Subscribe mid-sync, then finish with the very same model and revision.
      yield* SubscriptionRef.set(world.loading, true);
      const reloaded = yield* panel().pipe(
        Stream.take(2),
        Stream.tap(() => SubscriptionRef.set(world.loading, false)),
        Stream.runCollect,
      );
      expect(reloaded[0]).toBeNull();
      expect(reloaded[1]?.study.proposal).toEqual(proposed);
      const asked = { revision: pending.revision, output: "roller", mode, goal };
      const seen = yield* panel().pipe(
        Stream.take(3),
        Stream.zipWithIndex,
        Stream.mapEffect(([value, index]) =>
          Effect.gen(function* () {
            if (index === 0) yield* check(asked).pipe(Effect.provide(app));
            if (index === 1) {
              expect(
                (yield* call({ ...asked, output: "absent" }).pipe(Effect.provide(app))).isError,
              ).toBe(true);
              expect((yield* first(panel()))?.check).toEqual(asked);
              yield* drives.accept({ threadId: mine, revision: pending.revision });
            }
            return value;
          }),
        ),
        Stream.runCollect,
      );
      expect(seen.map((v) => [v?.study.state, v?.check])).toEqual([
        ["proposed", null],
        ["proposed", asked],
        ["confirmed", null],
      ]);
      const accepted = seen[2]!.study;
      yield* Effect.flip(drives.accept({ threadId: mine, revision: pending.revision }));
      expect(accepted.confirmed).toEqual(proposed);
      world.assembly = movedShaft;
      world.revision++;
      expect(yield* first(panel())).toBeNull();
      const stale = yield* first(panel({ ...drawing, assemblyRevision: 2 }));
      expect(stale?.study.state).toBe("stale");
      expect(stale?.study.review.reinspect).toEqual(["roller"]);
      expect(stale?.check).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(base)),
);
