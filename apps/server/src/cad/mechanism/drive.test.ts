import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type CadAssembly,
  type CadAssemblyStatus,
  EnvironmentId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeMicroversionId,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as CadAssemblies from "../assembly/CadAssemblies.ts";
import * as CadDrives from "./CadDrives.ts";
import { Study } from "./study.ts";

// Only the open robot is stood in for. Use the app's MCP registration, caller checks and disk store.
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
        name: args ? "cad_propose_drive" : "cad_read_drive",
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
const decodeStudy = Schema.decodeUnknownEffect(Study);
const read = (args?: Record<string, unknown>, threadId = mine) =>
  call(args, threadId).pipe(Effect.flatMap((result) => decodeStudy(result.structuredContent)));

const setup = () => {
  const world = { revision: 1, missing: [] as string[], onRead: () => {} };
  const unused = () => Effect.die("Only local reads are allowed");
  const robot = Layer.succeed(CadAssemblies.CadAssemblies)({
    open: unused,
    sync: unused,
    readFrom: unused,
    learnTabVersions: unused,
    drawWith: unused,
    readModel: unused,
    shapeOf: unused,
    loadShape: unused,
    read: () =>
      Effect.sync(() => {
        world.onRead();
        return { assembly, revision: world.revision };
      }),
    status: () =>
      Stream.sync((): CadAssemblyStatus => ({
        ref,
        name: "Bench",
        revision: world.revision,
        url: "local",
        syncedAt: "2026-01-01T00:00:00.000Z",
        shapes: ["ready"],
        isDrawingBroken: false,
        isLoading: false,
        stoppedBy: null,
        robot: {
          revision: world.revision,
          modelId: "bench",
          isWhole: true,
          placed: [],
          missing: world.missing,
        },
      })),
  });
  const app = McpHttpServer.layerCadDriveToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(CadDrives.layer),
    Layer.provide(robot),
    Layer.provide(liveThreadsLayer),
  );
  return { world, start: Layer.build(Layer.fresh(app)) };
};
const base = ServerConfig.layerTest(process.cwd(), { prefix: "cad-drive-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.effect("keeps confirmation separate from a corrected proposal even after restart", () =>
  Effect.gen(function* () {
    const { start, world } = setup();
    const app = yield* start;
    const empty = yield* read().pipe(Effect.provide(app));
    expect(empty.state).toBe("empty");
    const saved = yield* read({ revision: empty.revision, proposal }).pipe(Effect.provide(app));
    expect(saved.state).toBe("proposed");
    expect(saved.proposal).toEqual(proposal);
    expect(saved.confirmed).toBeNull();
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
    // A proposal made with one shape missing stays in history when the full drawing returns.
    world.missing = ["b"];
    const partial = yield* read().pipe(Effect.provide(restarted));
    yield* read({ revision: partial.revision, proposal: corrected }).pipe(
      Effect.provide(restarted),
    );
    world.missing = [];
    const restored = yield* read().pipe(Effect.provide(restarted));
    expect(restored).toMatchObject({
      state: "confirmed",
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
      const { start, world } = setup();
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
