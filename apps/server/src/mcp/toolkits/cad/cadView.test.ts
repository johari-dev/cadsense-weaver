import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type CadBatch,
  CadBatchId,
  type CadLocalError,
  CadLocalResult,
  type CadDraft,
  type CadDraftPreview,
  type CadMilestone,
  type CadOperation,
  type CadPictureRequest,
  type CadPictureResult,
  type CadViewDirection,
  CadRequestError,
  EnvironmentId,
  MessageId,
  NodeId,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeFeature,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { drawingCoverage } from "../../../cad/local/drawingCoverage.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as CadPictures from "../../../cad/pictures/CadPictures.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CadLoaded from "./loaded.ts";
import { trackEdit } from "./preview.ts";
import { noAssembly, importParts, type TestTable } from "./localCopies.testkit.ts";
import { guide, plate, plateIds, pulley } from "./plate.testkit.ts";

// Every call goes through the MCP server's HTTP route with an issued credential, and the drafts are the
// real ones. Only the drawing is stood in for: what these guard is what a picture claims to show.

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");
const empty = ThreadId.make("thread-without-a-part");
const CHECKED = OnshapeMicroversionId.make("c".repeat(24));
const EARLIER = OnshapeMicroversionId.make("e".repeat(24));
const batchId = CadBatchId.make("batch-1");

const SIZES = OnshapeElementId.make("f".repeat(24));
const sizes = (values: Readonly<Record<string, string>>): TestTable => ({
  variableStudioReference: { referenceElementId: SIZES },
  variables: Object.entries(values).map(([name, expression]) => ({
    type: "LENGTH",
    name,
    value: "0.08 m",
    expression,
    description: "",
  })),
});

const layerSessions = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-cad-view")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(NodeCrypto.layer),
);

interface View {
  readonly shape: string;
  readonly draftRevision: number;
  readonly notShown: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
  readonly screenshot: { readonly mimeType: string; readonly width: number };
}

const connect = Effect.fn("connect")(function* (
  threadId = mine,
  tables: ReadonlyArray<TestTable> = [],
  features: ReadonlyArray<object> = plate,
) {
  const copies = yield* importParts(
    new Map([
      [mine, features],
      [other, plate],
    ]),
    tables,
  );
  const draft = copies.mirror.readDraft({ threadId: mine });
  const synced = (yield* draft).manifest?.source.microversionId ?? null;
  const world = {
    /** The branch's model, as `CadModels` would keep it. */
    branch: null as OnshapeMicroversionId | null,
    synced,
    partsWithoutShape: 0,
    batch: null as CadBatch | null,
    preview: null as CadDraftPreview | null,
    /** Runs before a draft is read, as another holder of its lock would. */
    beforeRead: Effect.void as Effect.Effect<void>,
    /** What a rebuild on this computer answers. Unless a test says so, it cannot be done. */
    rebuild: Effect.fail(new CadRequestError({ reason: "storage-failed" })) as Effect.Effect<
      CadLocalResult,
      CadLocalError
    >,
    rebuilds: 0,
    current: { rebuilding: null, result: null } as CadLocalRebuilds.RebuildState,
    runStatus: "running" as "starting" | "running",
    messages: [] as Array<{
      view?: CadViewDirection;
      steering?: "completed" | "pending";
      restart?: boolean;
    }>,
    duringDraw: Effect.void as Effect.Effect<void>,
    withdrawn: false,
    /** The same for a milestone, given the draft it was. */
    rebuildMilestone: (_draft: CadDraft): Effect.Effect<CadLocalResult, CadLocalError> =>
      Effect.die("Looking at the draft rebuilds no milestone."),
    milestonesBuilt: [] as Array<string>,
    savedModelId: null as string | null,
    /** Why the part is older than the robot. */
    lag: null as CadPartAndRobot.PartLag | null,
    /** Why saved working files were refused. */
    problem: null as string | null,
    result: {} as Partial<Extract<CadPictureResult, { _tag: "drawn" }>>,
    fullParts: [] as Array<{ partId: string; name: string; shape: string }>,
    track: (_before: CadDraft, _after: CadDraft): void => {
      throw new Error("No rebuild service");
    },
  };
  const asked: Array<{
    modelId: string;
    request: Omit<CadPictureRequest, "byteLength" | "timeForViewsMs">;
    deadline: number | undefined;
  }> = [];
  const file = (modelId: string, microversionId: OnshapeMicroversionId) =>
    ({ modelId, microversionId, relativeUrl: "/model", byteLength: 1 }) as const;

  const sessions = yield* Layer.build(layerSessions);
  const { config } = yield* Context.get(sessions, McpSessionRegistry.McpSessionRegistry).issue({
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  });
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(McpHttpServer.layerCadViewToolkit, CadLoaded.loadedTools).pipe(
      Layer.provide(noAssembly),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CadMirror.CadMirror)({
            ...copies.mirror,
            readDraft: (input) =>
              Effect.map(
                Effect.andThen(world.beforeRead, copies.mirror.readDraft(input)),
                (read) => ({
                  ...read,
                  workingFilesProblem: world.problem,
                }),
              ),
          }),
          Layer.succeed(CadPartAndRobot.CadPartAndRobot)({
            preload: () => Effect.die("unused"),
            openRobot: () => Effect.die("An agent opens nothing."),
            syncRobot: () => Effect.die("An agent syncs nothing."),
            openPart: () => Effect.die("An agent opens nothing."),
            syncPart: () => Effect.die("An agent syncs nothing."),
            settled: () => Effect.void,
            followMerge: () => Effect.die("An agent merges nothing."),
            lags: () => Effect.die("unused"),
            robotStatus: () => Stream.die("unused"),
            partLag: () => Effect.suspend(() => Effect.succeed(world.lag)),
            partStatus: () => Stream.die("unused"),
          }),
          Layer.succeed(CadModels.CadModels)({
            read: ({ threadId: of, source }) => {
              const noModel = Effect.fail(new CadRequestError({ reason: "no-model" }));
              // As in `CadModels`, only the last shape is there.
              if (source._tag === "local")
                return of === mine && source.modelId === world.savedModelId
                  ? Effect.succeed({
                      modelId: source.modelId,
                      relativeUrl: "/model",
                      byteLength: 1,
                      source,
                    })
                  : noModel;
              if (source._tag === "milestone") return noModel;
              const version = source._tag === "synced" ? world.synced : world.branch;
              return version === null ||
                (source._tag === "synced" && version !== source.base?.microversionId)
                ? noModel
                : Effect.succeed({ ...file(`${of} ${source._tag}`, version), source });
            },
            save: () => Effect.die("unused"),
            keepPreview: () => Effect.die("unused"),
            syncedCopies: () => Effect.succeed([]),
            adoptSynced: () => Effect.die("unused"),
            noteFaceMakers: () => Effect.die("unused"),
            lookBatch: () => Effect.die("unused"),
            dropBatch: () => Effect.die("unused"),
            dropSynced: () => Effect.die("unused"),
            saveLocal: () => Effect.die("unused"),
            keptMilestone: () => Effect.succeed(null),
            noteDraftShape: () => Effect.void,
            keptChanges: Stream.empty,
            keptMilestones: () => Effect.succeed(new Set()),
            dropLocal: () => Effect.die("unused"),
            shapesOf: () =>
              Effect.succeed({
                onshapePath: null,
                synced: "same",
                storedAt: null,
                partsWithoutShape: world.partsWithoutShape,
                localRevision: null,
                milestoneId: null,
              }),
          }),
          Layer.succeed(CadLocalRebuilds.CadLocalRebuilds)({
            current: () => Effect.succeed(world.current),
            watch: () => Stream.never,
            releaseAssembly: Effect.void,
            withEstimates: (_, states) => states,
            preparePart: () => Effect.die("unused"),
            isBlocked: () => world.withdrawn,
            compareDraft: () => Effect.succeed(null),
            comparePreview: () => Effect.succeed(null),
            compareSent: () => Effect.die("Looking compares nothing."),
            headerForSend: () => Effect.die("unused"),
            checkSizesForPick: () => Effect.die("unused"),
            drawingFile: () => Effect.die("unused"),
            partsOfDrawing: (_, model) =>
              Effect.succeed(
                world.fullParts.length
                  ? typeof model === "string"
                    ? world.fullParts
                    : world.fullParts.map((part) => ({ ...part, shape: "old" }))
                  : null,
              ),
            whyNotCompared: () => Effect.die("Looking compares nothing."),
            rebuildMilestone: (input) =>
              Effect.andThen(
                Effect.sync(() => world.milestonesBuilt.push(input.milestoneId)),
                Effect.flatMap(copies.mirror.milestoneDraft(input), (read) =>
                  world.rebuildMilestone(read.draft),
                ),
              ),
            rebuild: () =>
              Effect.suspend(() => {
                world.rebuilds += 1;
                return Effect.tap(world.rebuild, ({ modelId, partly }) =>
                  Effect.sync(() => (world.savedModelId = modelId ?? partly?.modelId ?? null)),
                );
              }),
          }).pipe(
            Layer.tap((services) =>
              Effect.gen(function* () {
                const local = Context.get(services, CadLocalRebuilds.CadLocalRebuilds);
                const scope = yield* Context.get(
                  sessions,
                  McpSessionRegistry.McpSessionRegistry,
                ).resolve(config.authorizationHeader.slice(7));
                world.track = (before, after) =>
                  trackEdit(scope!.thread, local, null, before, after);
              }),
            ),
          ),
          Layer.succeed(CadBatches.CadBatches)({
            sync: () => Effect.die("unused"),
            watchDraft: () => Stream.never,
            previewStatus: () => Stream.die("Never wait on the preview."),
            checkDraft: () => Effect.die("Looking starts no checks."),
            currentVerdict: () =>
              Effect.sync(() =>
                world.preview?._tag === "failed"
                  ? {
                      _tag: "disagrees" as const,
                      draftRevision: world.preview.draftRevision,
                      causes: world.preview.problems.map((problem) => ({
                        _tag: "failed" as const,
                        problem,
                      })),
                    }
                  : null,
              ),
            previewFor: () => Stream.die("No assembly preview in a tool call."),
            betweenActions: (_, work) => work,
            latest: () => Stream.make(world.batch),
            lastSend: () => Effect.die("Looking needs no Send details."),
            setTarget: () => Effect.die("Looking links nothing."),
            apply: () => Effect.die("Looking applies nothing."),
            merge: () => Effect.die("Looking merges nothing."),
            checkMerge: () => Effect.die("Looking asks Onshape nothing."),
            stopSend: () => Effect.die("Looking asks Onshape nothing."),
            discard: () => Effect.die("Looking discards nothing."),
          }),
          Layer.succeed(CadPictures.CadPictures)({
            draw: (modelId, request, deadline) =>
              Effect.gen(function* () {
                yield* world.duringDraw;
                asked.push({ modelId, request, deadline });
                return {
                  _tag: "drawn",
                  jpeg: "AAAA",
                  width: 1520,
                  height: 1200,
                  size: [60, 40, 6],
                  parts: [{ partId: "JHD", name: "Part 1" }],
                  cameras: request.views.map(() => ({ azimuth: 0, elevation: 0 })),
                  partsInShape: 1,
                  unknownParts: [],
                  leftOut: [],
                  unknown: [],
                  ...world.result,
                } as const;
              }),
          }),
        ),
      ),
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              getThreadRecords: (id, _fields, filter) =>
                Effect.sync(() => {
                  expect(id).toBe(threadId);
                  expect(filter?.runIds).toEqual(["run:mcp-test"]);
                  expect(filter?.turnItemRunIds).toEqual(["run:mcp-test"]);
                  expect(filter?.turnItemStatuses).toEqual(["completed", "pending"]);
                  const shell = McpToolAccessTestkit.liveThreadShell(id);
                  return {
                    ...McpToolAccessTestkit.idleThreadProjection(shell),
                    runs: [
                      {
                        id: shell.activeRunId!,
                        threadId: id,
                        ordinal: 1,
                        providerInstanceId: shell.providerInstanceId,
                        modelSelection: shell.modelSelection,
                        providerThreadId: null,
                        userMessageId: MessageId.make("message-" + (world.messages.length - 1)),
                        rootNodeId: NodeId.make(
                          world.messages.at(-1)?.restart ? "replacement" : "first",
                        ),
                        activeAttemptId: null,
                        status: world.runStatus,
                        requestedAt: shell.createdAt,
                        startedAt: shell.createdAt,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    ],
                    turnItems: world.messages.map(
                      ({ view: cadView, steering, restart }, ordinal) => ({
                        id: TurnItemId.make("item-" + ordinal),
                        messageId: MessageId.make("message-" + ordinal),
                        threadId: id,
                        ordinal,
                        type: "user_message" as const,
                        createdBy: "user" as const,
                        creationSource: "web" as const,
                        status: steering ?? ("completed" as const),
                        inputIntent:
                          steering || restart ? ("steer" as const) : ("queued_turn" as const),
                        runId: shell.activeRunId,
                        nodeId: NodeId.make(restart ? "replacement" : "first"),
                        parentItemId: null,
                        nativeItemRef: null,
                        providerThreadId: null,
                        providerTurnId: steering ? ProviderTurnId.make("active") : null,
                        title: null,
                        startedAt: shell.createdAt,
                        completedAt: shell.updatedAt,
                        updatedAt: shell.updatedAt,
                        text: "Remove the upper left lug",
                        attachments: [],
                        context: cadView && { version: 1 as const, records: [], cadView },
                      }),
                    ),
                  };
                }),
            }),
          ),
        ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer)),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.succeedContext(sessions)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", config.authorizationHeader)),
  );
  const post = (method: string, params: object, headers: Record<string, string> = {}) =>
    http.post("/mcp", {
      headers: { accept: "application/json, text/event-stream", ...headers },
      body: HttpBody.text(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        "application/json",
      ),
    });
  const opened = yield* post("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cad-view-test", version: "1.0.0" },
  });
  const session = {
    "mcp-session-id": opened.headers["mcp-session-id"] ?? "",
    "mcp-protocol-version": "2025-06-18",
  };
  const call = (args: object = {}) =>
    post("tools/call", { name: "cad_view", arguments: args }, session).pipe(
      Effect.flatMap((response) => response.json),
      Effect.map(
        (body) =>
          (
            body as unknown as {
              readonly result: {
                readonly isError: boolean;
                readonly structuredContent: View;
                readonly content: ReadonlyArray<{ type: string; text: string; mimeType?: string }>;
              };
            }
          ).result,
      ),
    );
  return {
    world,
    asked,
    draft,
    call,
    listed: post("tools/list", {}, session).pipe(Effect.flatMap((response) => response.json)),
    /** The answer, and what the page was asked to draw for it. */
    look: (args: object = {}) =>
      Effect.map(call(args), (result) => {
        if (result.isError) throw new Error(result.content[0]?.text);
        const { modelId, request, deadline } = asked.at(-1)!;
        const caption = request.caption.map(({ text }) => text).join("\n");
        return {
          ...result.structuredContent,
          modelId,
          request,
          deadline,
          caption,
          content: result.content,
        };
      }),
    edit: (...operations: ReadonlyArray<CadOperation>) => copies.editAsUser(mine, operations),
    /** The user sets values in Variable Studios, and takes back the others. */
    setValues: Effect.fn("setValues")(function* (values: Readonly<Record<string, string>>) {
      const { revision } = yield* draft;
      const variableChanges = Object.entries(values).map(([name, expression]) => ({
        elementId: SIZES,
        name,
        expression,
      }));
      const input = { threadId: mine, revision, operations: [], variableChanges };
      yield* copies.mirror.updateDraft(input, "user");
    }),
    syncFeatures: (features: unknown) => copies.syncFeatures(mine, features),
    syncTables: (changed: ReadonlyArray<TestTable>) => copies.syncTables(mine, changed),
    keep: Effect.fn("keep")(function* (name: string, threadId = mine) {
      const { revision } = yield* copies.mirror.readDraft({ threadId });
      return yield* copies.mirror.saveMilestone({ threadId, revision, name }, "agent");
    }),
    /** The user goes back to a milestone, and Weaver keeps the present first. */
    goBackTo: Effect.fn("goBackTo")(function* ({ milestoneId }: CadMilestone) {
      const { revision } = yield* draft;
      yield* copies.mirror.restoreMilestone({ threadId: mine, milestoneId, revision });
    }),
    startPart: copies.mirror.startPart({ threadId: mine }, "user"),
    mirror: copies.mirror,
  };
});

const live = <A, E>(
  name: string,
  test: () => Effect.Effect<A, E, Effect.Services<ReturnType<typeof connect>>>,
) => it.effect(name, () => Effect.scoped(test()).pipe(Effect.provide(NodeHttpServer.layerTest)));

const remove = (featureId: string): CadOperation => ({
  _tag: "delete-feature",
  featureId: OnshapeFeatureId.make(featureId),
});
const decodeFeature = Schema.decodeUnknownSync(OnshapeFeature);
const resize = (depth: string): CadOperation => {
  const feature = plate.find(({ featureId }) => featureId === plateIds.plate)!;
  const parameters = feature.parameters.map((one) =>
    "parameterId" in one && one.parameterId === "depth" ? { ...one, expression: depth } : one,
  );
  return {
    _tag: "update-feature",
    feature: decodeFeature({ ...feature, parameters }),
  };
};
/** The draft as a batch would have sent it, checked by Onshape. */
const checkedBatch = (draft: CadDraft, change: Partial<CadBatch> = {}): CadBatch => {
  if (draft.manifest === null) throw new Error("A part that is not in Onshape has no batch.");
  const { source } = draft.manifest;
  return {
    batchId,
    plan: { source, draftRevision: draft.revision, operations: draft.operations },
    state: { _tag: "ready-to-merge", problems: [] },
    branchWorkspaceId: null,
    checkedAgainst: source.microversionId,
    checkedBranch: CHECKED,
    replacedBranchIds: [],
    featureIds: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    ...change,
  };
};

live("shows the synced shape of its own thread, and says it has everything", () =>
  Effect.gen(function* () {
    const { look } = yield* connect();
    const view = yield* look();
    expect(view.modelId).toBe("thread-mine synced");
    expect(view.shape).toContain("synced 1970-01-01");
    expect(view.notShown).toEqual([]);
    expect(view.caption).toContain("Every change in the draft is in this picture");
    expect(view.content.map(({ type, mimeType }) => mimeType ?? type)).toEqual([
      "text",
      "image/jpeg",
    ]);
  }),
);

live("a failed preview reaches the agent with the picture in text and structured content", () =>
  Effect.gen(function* () {
    const { world, call } = yield* connect();
    world.preview = {
      _tag: "failed",
      draftRevision: 1,
      problems: [
        {
          featureId: OnshapeFeatureId.make("cap"),
          name: "Cap",
          featureType: "extrude",
          status: "ERROR",
          parameterId: null,
          operationIndex: 0,
          reason: "Missing face",
          brokenBefore: false,
        },
      ],
    };
    const result = yield* call();
    expect(result.content.map(({ type }) => type)).toEqual(["text", "image"]);
    expect(result.content[0]?.text).toContain("Missing face");
    expect(result.structuredContent).toMatchObject({
      preview: expect.arrayContaining([expect.stringContaining("Missing face")]),
    });
  }),
);

live("is there from the agent's first request on, as the other tools for a part are", () =>
  Effect.gen(function* () {
    const { listed } = yield* connect();
    expect(yield* listed).toMatchObject({
      result: { tools: [{ name: "cad_view", _meta: { "anthropic/alwaysLoad": true } }] },
    });
  }),
);

live("marks a spot, and says what the mark is", () =>
  Effect.gen(function* () {
    const { look, call } = yield* connect();
    const plain = yield* look();
    expect(plain.request).not.toHaveProperty("mark");
    expect(plain.caption).not.toContain("ring");
    const view = yield* look({ mark: [12.5, 0, 6] });
    expect(view.request.mark).toEqual([12.5, 0, 6]);
    expect(view.caption).toContain("Pink ring: 12.5, 0, 6 mm");
    expect((yield* call({ mark: [12.5, 0] })).isError).toBe(true);
  }),
);

live("names every draft change the synced shape lacks, in the text and on the picture", () =>
  Effect.gen(function* () {
    const { look, edit } = yield* connect();
    yield* edit(remove(plateIds.group), remove(plateIds.loft));
    const view = yield* look({ onshape: true });
    expect(view.modelId).toBe("thread-mine synced");
    expect(view.notShown).toEqual(expect.arrayContaining(['Deleted "Group"', 'Deleted "Neck"']));
    expect(view.caption).toContain("NOT SHOWN, 2 draft changes");
    expect(view.caption).toContain('Deleted "Neck"');
    expect(view.caption).not.toContain("Every change");
  }),
);

live("shows the checked branch, with its changes in blue", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(remove(plateIds.loft), resize("7 mm"));
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    const view = yield* look();
    expect(view.modelId).toBe("thread-mine batch");
    expect(view.shape).toContain("temporary branch");
    expect(view.notShown).toEqual([]);
    expect(view.caption).toContain("Every change in the draft is in this picture");
    // A deleted feature has no faces to show, so it is named instead.
    expect(view.caption).toContain('Deleted in this branch: "Neck"');
    expect(view.notes).toEqual(['Deleted in this branch: "Neck".']);
    expect(view.request.highlight).toEqual([{ id: plateIds.plate, name: '"Plate"' }]);
    expect((yield* look({ highlight: [] })).request.highlight).toEqual([]);
  }),
);

live("tells apart what changed in the draft after the branch was made", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    const { baseFeatures } = yield* draft;
    yield* edit(remove(plateIds.group));
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    // The user takes one change back and makes another.
    const group = baseFeatures.find(({ featureId }) => featureId === plateIds.group)!;
    yield* edit({
      _tag: "add-feature",
      feature: group,
      afterFeatureId: OnshapeFeatureId.make(plateIds.loft),
    });
    yield* edit(remove(plateIds.edges));
    const view = yield* look({ onshape: true });
    expect(view.modelId).toBe("thread-mine batch");
    expect(view.notShown).toEqual(['Deleted "Slot edges"']);
    expect(view.caption).toContain('SHOWN BUT NO LONGER IN THE DRAFT: Deleted "Group"');
  }),
);

live("never draws a branch that stands for nothing any more", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(remove(plateIds.loft));
    const checked = checkedBatch(yield* draft);
    world.branch = CHECKED;
    const merged = { mergedInto: null, microversionId: CHECKED, unchecked: false };
    for (const state of [
      { _tag: "discarded", mayBeInMain: false },
      { _tag: "merged", ...merged },
      { _tag: "merged-unverified", ...merged },
      { _tag: "merged-broken", ...merged, problems: [] },
    ] as const) {
      world.batch = { ...checked, state };
      const view = yield* look({ onshape: true });
      expect(view.modelId, state._tag).toBe("thread-mine synced");
      expect(view.notShown, state._tag).toEqual(['Deleted "Neck"']);
    }
  }),
);

live("lists the changes as not shown while a checked branch is being sent again", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const checked = checkedBatch(yield* draft);
    world.branch = CHECKED;
    // Without what is in the features, as `CadBatches` sends a batch that is at work.
    const operations = checked.plan.operations.map((operation) =>
      operation._tag === "delete-feature"
        ? operation
        : { ...operation, feature: { ...operation.feature, parameters: [] } },
    );
    for (const state of [
      { _tag: "applying", appliedOperations: 1 },
      { _tag: "checking" },
    ] as const) {
      world.batch = { ...checked, state, plan: { ...checked.plan, operations } };
      const view = yield* look({ onshape: true });
      expect(view.modelId).toBe("thread-mine synced");
      expect(view.notShown).toEqual([expect.stringMatching(/Edited "Plate".*7 mm/)]);
      expect(view.caption).not.toContain("NO LONGER IN THE DRAFT");
    }
  }),
);

live("says what is not sure about a branch whose merge or start went differently", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(remove(plateIds.loft));
    const checked = checkedBatch(yield* draft);
    world.branch = CHECKED;
    const failure = { _tag: "stopped", reason: "branch-changed" } as const;
    for (const [change, doubt] of [
      [{ state: { _tag: "merging" } }, "result is not known"],
      [{ state: { _tag: "interrupted", during: "merging" } }, "result is not known"],
      [{ state: { _tag: "failed", failure } }, "may have changed or be gone"],
      [{ state: { _tag: "interrupted", during: "applying" } }, "from before that"],
      [{ mayBeInMain: true }, "result is not known"],
      [{ checkedAgainst: EARLIER }, "another version of main"],
    ] as const) {
      world.batch = { ...checked, ...change };
      const view = yield* look();
      expect(view.modelId).toBe("thread-mine batch");
      expect(view.caption).toContain(doubt);
      expect(view.notes.join()).toContain(doubt);
      expect(view.caption).not.toContain("Every change");
    }
  }),
);

live("falls back to the synced shape, and says so, when the branch's own is missing or older", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(remove(plateIds.loft));
    world.batch = checkedBatch(yield* draft);
    for (const version of [null, EARLIER]) {
      world.branch = version;
      const view = yield* look({ onshape: true });
      expect(view.modelId).toBe("thread-mine synced");
      expect(view.notShown).toEqual(['Deleted "Neck"']);
      expect(view.caption).toContain("that shape is not here");
    }
  }),
);

live("Y1 shows no synced shape that is of another version than the feature list", () =>
  Effect.gen(function* () {
    const { call, world } = yield* connect();
    world.synced = EARLIER;
    const result = yield* call();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("which a sync does again");
  }),
);

live("finds an added feature under the id Onshape gave it", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    const added = OnshapeFeatureId.make("draft-hole");
    const given = OnshapeFeatureId.make("FGivenByOnshape_0");
    const { workingFeatures } = yield* draft;
    const slot = workingFeatures.find(({ featureId }) => featureId === plateIds.slot)!;
    yield* edit({
      _tag: "add-feature",
      feature: { ...slot, featureId: added, name: "Second slot" },
      afterFeatureId: workingFeatures.at(-1)!.featureId,
    });
    world.batch = checkedBatch(yield* draft, { featureIds: { [added]: given } });
    world.branch = CHECKED;
    const view = yield* look({ fit: [added] });
    expect(view.request.fit).toEqual([given]);
    expect(view.request.highlight).toEqual([{ id: given, name: '"Second slot"' }]);
    world.result = { unknownParts: [given] };
    const { notes, request } = yield* look({ hide: [added] });
    expect(request.hide).toEqual([given]);
    expect(notes.join()).toContain('"Second slot" is not a part');
  }),
);

live("does not claim to have edits that the draft refused", () =>
  Effect.gen(function* () {
    const { look, world } = yield* connect();
    world.problem = "features.json is not valid JSON.";
    const view = yield* look();
    expect(view.caption).toContain("features.json is not valid JSON.");
    expect(view.notes).toEqual(["features.json is not valid JSON."]);
    expect(view.caption).not.toContain("Every change");
  }),
);

live("does not claim to show every change when parts are left out", () =>
  Effect.gen(function* () {
    const { look, world } = yield* connect();
    world.result = { partsInShape: 3 };
    for (const args of [{ only: ["Part 1"] }, { hide: ["Lid"] }]) {
      const view = yield* look(args);
      expect(view.caption).not.toContain("Every change");
      expect(view.notes).toEqual(["Only 1 of 3 parts are drawn."]);
    }
    world.result = { partsInShape: 3, leftOut: ["Lid"] };
    const { notes } = yield* look({ hide: ["Lid"], fit: ["Lid"] });
    expect(notes.at(-1)).toBe("Not drawn, so not blue or zoomed in on: Lid");
  }),
);

live("never draws the branch of another Part Studio, workspace or document", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(remove(plateIds.loft));
    const checked = checkedBatch(yield* draft);
    world.branch = CHECKED;
    const id = "9".repeat(24);
    for (const other of [
      { elementId: OnshapeElementId.make(id) },
      { workspaceId: OnshapeWorkspaceId.make(id) },
      { documentId: OnshapeDocumentId.make(id) },
    ]) {
      const source = { ...checked.plan.source, ...other };
      world.batch = { ...checked, plan: { ...checked.plan, source } };
      const view = yield* look({ onshape: true });
      expect(view.modelId, Object.keys(other).join()).toBe("thread-mine synced");
      expect(view.caption).not.toContain("temporary branch");
    }
  }),
);

live("cuts long names between characters", () =>
  Effect.gen(function* () {
    const { look, world } = yield* connect();
    world.result = { parts: [{ partId: "JHD", name: `${"a".repeat(78)}😀 plate` }] };
    const { content } = yield* look();
    expect(content[0]?.text.isWellFormed()).toBe(true);
  }),
);

/** What the rebuild says of `draft` when it ends at `stopAt`, or builds everything. */
const rebuilt = (
  draft: CadDraft,
  stopAt?: string,
  change: Partial<CadLocalResult> = {},
): CadLocalResult => {
  const { workingFeatures, operations, revision } = draft;
  const end = workingFeatures.findIndex(({ featureId }) => featureId === stopAt);
  const absent = new Set(
    end === -1 ? [] : workingFeatures.slice(end).map(({ featureId }) => featureId),
  );
  return decodeResult({
    draftRevision: revision,
    ...(draft.manifest && {
      coverage: {
        source: draft.manifest.source,
        features: operations.map((operation) => {
          const featureId =
            operation._tag === "delete-feature" ? operation.featureId : operation.feature.featureId;
          return { featureId, drawn: !absent.has(featureId) };
        }),
        sizes: draft.variableChanges.map(({ elementId, name }) => ({
          elementId,
          name,
          drawn: true,
        })),
      },
    }),
    features: workingFeatures.map(({ featureId }) => ({
      featureId,
      status: absent.has(featureId) ? "NOT_BUILT" : "OK",
      message: null,
      parameterId: null,
    })),
    stop:
      stopAt === undefined
        ? null
        : { featureId: stopAt, reason: "not-supported", message: "This pick finds nothing." },
    leftOut: operations.flatMap((operation) =>
      operation._tag !== "delete-feature" && absent.has(operation.feature.featureId)
        ? [
            {
              featureId: operation.feature.featureId,
              name: operation.feature.name,
              change: "edited",
            },
          ]
        : [],
    ),
    modelId: `${mine} local ${revision}`,
    ...change,
  });
};
const decodeResult = Schema.decodeUnknownSync(CadLocalResult);
const rename = (featureId: string, name: string): CadOperation => ({
  _tag: "update-feature",
  feature: decodeFeature({ ...plate.find((one) => one.featureId === featureId)!, name }),
});

// The full rebuild stops in the synced part. The body drawing still includes that part
// and the mirror, and may omit a later edit.
for (const missing of [false, true]) {
  live(
    missing
      ? "names only the missing edit after a mirror"
      : "shows a mirror on synced bodies without rebuild warnings",
    () =>
      Effect.gen(function* () {
        const { look, edit, draft, world } = yield* connect();
        const mirror = decodeFeature({
          btType: "BTMFeature-134",
          featureId: "copy",
          featureType: "mirror",
          name: "Mirror",
          parameters: [],
        });
        const removeBody = decodeFeature({
          btType: "BTMFeature-134",
          // As deletePart writes it. A deletion written by hand always gets a note.
          featureId: "deletePart1",
          featureType: "deleteBodies",
          name: "Remove belt",
          parameters: [
            {
              btType: "BTMParameterQueryList-148",
              parameterId: "entities",
              queries: [
                {
                  btType: "BTMIndividualQuery-138",
                  queryString:
                    'query=qClosestTo(qBodyType(qCreatedBy(makeId("copy"), EntityType.BODY), BodyType.SOLID), vector(0.00000, 0.00000, 0.00000) * millimeter);',
                },
              ],
            },
          ],
        });
        yield* edit(
          {
            _tag: "add-feature",
            feature: mirror,
            afterFeatureId: OnshapeFeatureId.make(plateIds.group),
          },
          { _tag: "add-feature", feature: removeBody, afterFeatureId: mirror.featureId },
        );
        const now = yield* draft;
        const strict = rebuilt(now, plateIds.outline, { modelId: null });
        const result = decodeResult({
          ...strict,
          originalStop: strict.stop,
          partly: {
            bodyPreview: true,
            modelId: "mirrored",
            features: strict.features.map((row) =>
              row.featureId === mirror.featureId ||
              (!missing && row.featureId === removeBody.featureId)
                ? { ...row, status: "OK" }
                : row,
            ),
            made: [{ partId: "copy", name: "Mirrored plate" }],
            doubtful: [],
            leftOut: missing
              ? [{ featureId: removeBody.featureId, name: removeBody.name, change: "added" }]
              : [],
          },
        });
        world.rebuild = Effect.succeed({ ...result, ...drawingCoverage(now, result) });
        const view = yield* look();
        expect(view.modelId).toBe("mirrored");
        expect(view.notShown).toEqual(missing ? [expect.stringContaining("Remove belt")] : []);
        expect(view.notes).toEqual([]);
        const title = "Drawn on this computer, draft revision " + now.revision + ".";
        expect(view.request.caption).toEqual([
          ...(missing ? [{ text: "Not in this picture: " + view.notShown[0], warning: true }] : []),
          { text: title, warning: false },
        ]);
        expect(view.shape).toBe(view.caption);
        expect(view.request.highlight).toEqual([{ id: mirror.featureId, name: '"Mirror"' }]);
      }),
  );
}

live("shows the draft as this computer rebuilt it, and never as Onshape's", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"), remove(plateIds.group));
    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    const view = yield* look();
    expect(view.modelId).toMatch(/^thread-mine local/);
    expect(view.shape).toBe(`Drawn on this computer, draft revision ${view.draftRevision}.`);
    expect(view.request.caption[0]).toEqual({ text: view.shape, warning: false });
    expect(view.notShown).toEqual([]);
    expect(view.request.highlight).toEqual([{ id: plateIds.plate, name: '"Plate"' }]);
    expect(view.caption).toContain('Deleted in the draft: "Group"');

    const onshape = yield* look({ onshape: true });
    expect(onshape.modelId).toBe("thread-mine synced");
    expect(onshape.notShown).toHaveLength(2);
    expect(world.rebuilds).toBe(1);
  }),
);

live("says where the rebuild ended and everything that is not in its shape", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"), rename(plateIds.loft, "Long neck"));
    world.rebuild = Effect.succeed(rebuilt(yield* draft, plateIds.edges));
    const view = yield* look();
    expect(view.modelId).toMatch(/^thread-mine local/);
    expect(view.notShown).toEqual([expect.stringContaining('Edited "Neck"')]);
    expect(view.caption).toContain(
      'ended at "Slot edges" (Onshape may still build it): This pick finds nothing.',
    );
    // Also what the draft never touched, which would otherwise look deleted.
    expect(view.caption).toContain(
      'NOT BUILT, so not in this shape, 3 features: "Slot edges", "Long neck", "Group"',
    );
    expect(view.request.highlight).toEqual([{ id: plateIds.plate, name: '"Plate"' }]);
    expect(view.caption).not.toContain("Every change");
  }),
);

live("explains the guide point when a custom support leaves no picture", () =>
  Effect.gen(function* () {
    const { call, edit, draft, world } = yield* connect(mine, [], pulley);
    yield* edit({
      _tag: "add-feature",
      feature: decodeFeature(guide),
      afterFeatureId: OnshapeFeatureId.make("pitch"),
    });
    const now = yield* draft;
    world.rebuild = Effect.succeed(
      rebuilt(now, "FABCDEFGHIJKLMN_0", {
        modelId: null,
        stop: {
          reason: "not-supported",
          featureId: OnshapeFeatureId.make("FABCDEFGHIJKLMN_0"),
          message: "A custom feature from another document cannot be built here.",
        },
      }),
    );
    const answer = yield* call();
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).toMatch(
      /shaft.start.*Pitch sketch.*custom feature.*Pulley grooves/,
    );
  }),
);

live("offers Onshape's shape without drawing it, when the rebuild has nothing more to show", () =>
  Effect.gen(function* () {
    const { call, edit, draft, world, asked } = yield* connect();
    yield* edit(rename(plateIds.loft, "Long neck"));
    const now = yield* draft;
    const failed = { featureId: null, message: "Not as Onshape has it." };
    for (const [rebuild, reason] of [
      [
        Effect.succeed(rebuilt(now, plateIds.edges)),
        'ended at "Slot edges" (Onshape may still build it):',
      ],
      [
        Effect.succeed(
          rebuilt(now, plateIds.edges, {
            stop: { ...failed, reason: "not-supported", isFinal: true },
          }),
        ),
        "writing it another way does not help here",
      ],
      [
        Effect.succeed(
          rebuilt(now, plateIds.outline, {
            stop: { ...failed, reason: "differs-from-onshape" },
            modelId: null,
          }),
        ),
        "Not as Onshape has it.",
      ],
      [Effect.succeed(rebuilt(now, undefined, { modelId: null })), "makes no solid"],
      [Effect.fail(new CadRequestError({ reason: "storage-failed" })), "could not rebuild"],
      [
        Effect.succeed(rebuilt(now, undefined, { draftRevision: now.revision + 1 })),
        "was edited while",
      ],
    ] as const) {
      world.rebuild = rebuild;
      const reply = yield* call();
      expect(reply.isError).toBe(true);
      expect(reply.content[0]?.text).toContain(reason);
      expect(reply.content[0]?.text).toContain("onshape");
      expect(asked).toHaveLength(0);
    }
  }),
);

live("does not wait long for a rebuild", () =>
  Effect.gen(function* () {
    const { call, edit, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const [asked, done] = [yield* Deferred.make<void>(), yield* Deferred.make<never>()];
    // Parts of the real one cannot be interrupted either.
    world.rebuild = Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(done)).pipe(
      Effect.uninterruptible,
    );
    const calling = yield* Effect.forkChild(call());
    yield* Deferred.await(asked);
    yield* TestClock.adjust("15 seconds");
    const view = yield* Fiber.join(calling);
    yield* Deferred.interrupt(done);
    expect(view.isError).toBe(true);
    expect(view.content[0]?.text).toContain("still rebuilding the draft");
  }),
);

live("names features that failed in the rebuild, also when it went on to the end", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const result = rebuilt(yield* draft);
    world.rebuild = Effect.succeed({
      ...result,
      features: result.features.map((one) => ({
        ...one,
        status:
          one.featureId === plateIds.edges
            ? "ERROR"
            : one.featureId === plateIds.loft
              ? "WARNING"
              : one.status,
      })),
    });
    const { caption } = yield* look();
    expect(caption).toContain("Drawn on this computer");
    expect(caption).toContain(
      'FAILED, as in Onshape before, so not in this shape, 1 feature: "Slot edges"',
    );
    expect(caption).toContain('Rebuilt with a warning, 1 feature: "Neck"');
    expect(caption).not.toContain("Every change");
  }),
);

live("speaks of the newer draft when somebody edits it during the rebuild", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const before = (yield* draft).revision;
    const edited = Effect.andThen(edit(rename(plateIds.loft, "Long neck")), draft).pipe(
      Effect.orDie,
    );
    world.rebuild = Effect.map(edited, (now) => rebuilt(now));
    const view = yield* look();
    const { revision } = yield* draft;
    expect(revision).toBeGreaterThan(before);
    expect(view.modelId).toBe(`thread-mine local ${revision}`);
    expect(view.draftRevision).toBe(revision);
    expect(view.caption).toContain(`draft revision ${revision}.`);
    expect(view.request.highlight.map(({ id }) => id)).toEqual([plateIds.plate, plateIds.loft]);

    // The same when the rebuild shows nothing more, so the old picture is withheld.
    const again = Effect.andThen(edit(rename(plateIds.edges, "Rounded")), draft).pipe(Effect.orDie);
    world.rebuild = Effect.map(again, (now) => rebuilt(now, plateIds.plate));
    const fallback = yield* call();
    expect(fallback.isError).toBe(true);
    expect(fallback.content[0]?.text).toContain("Rounded");
  }),
);

live("goes back to Onshape's shape when that has everything after the rebuild", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const now = yield* draft;
    // The user takes the edit back meanwhile, so nothing is left that Onshape's shape lacks.
    const back = Effect.andThen(edit(resize("6 mm")), draft).pipe(Effect.orDie);
    world.rebuild = Effect.map(back, (later) => rebuilt(later));
    const view = yield* look();
    expect(view.draftRevision).toBe(now.revision + 1);
    expect(view.modelId).toBe("thread-mine synced");
    expect(view.notShown).toEqual([]);
  }),
);

live("notices a branch that is checked or discarded during the rebuild", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const now = yield* draft;
    const checked = checkedBatch(now);
    world.branch = CHECKED;
    world.rebuild = Effect.sync(() => {
      world.batch = checked;
      return rebuilt(now);
    });
    expect((yield* look()).modelId).toBe("thread-mine batch");

    yield* edit(rename(plateIds.loft, "Long neck"));
    const later = yield* draft;
    world.rebuild = Effect.sync(() => {
      world.batch = { ...checked, state: { _tag: "discarded", mayBeInMain: false } };
      return rebuilt(later, plateIds.plate);
    });
    const view = yield* call();
    expect(view.isError).toBe(true);
    expect(view.content[0]?.text).not.toContain("temporary branch");
  }),
);

live("gives the drawing only the time that the rebuild left", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const result = rebuilt(yield* draft);
    const asked = yield* Deferred.make<void>();
    world.rebuild = Effect.andThen(
      Deferred.succeed(asked, undefined),
      Effect.sleep("10 seconds"),
    ).pipe(Effect.as(result));
    const looking = yield* Effect.forkChild(look());
    yield* Deferred.await(asked);
    yield* TestClock.adjust("10 seconds");
    const { deadline } = yield* Fiber.join(looking);
    expect(deadline).toBe(55_000);
  }),
);

live("rebuilds nothing when Onshape's shape has all of the draft", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    world.rebuild = Effect.die("There is nothing to rebuild.");
    expect((yield* look()).modelId).toBe("thread-mine synced");
    yield* edit(resize("7 mm"));
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    expect((yield* look()).modelId).toBe("thread-mine batch");
  }),
);

live("goes from the checked branch to the rebuild once the draft has more", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    yield* edit(rename(plateIds.loft, "Long neck"));
    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    const view = yield* look();
    expect(view.modelId).toMatch(/^thread-mine local/);
    expect(view.notShown).toEqual([]);
  }),
);

live("shows the first part of a Part Studio that had none", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    world.synced = null;
    expect((yield* call()).content[0]?.text).toContain("could not rebuild");
    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    expect((yield* look()).modelId).toMatch(/^thread-mine local/);
  }),
);

live("says which names meant nothing, and which views were left out", () =>
  Effect.gen(function* () {
    const { look, world } = yield* connect();
    world.result = {
      unknown: [plateIds.outline, "Shaft"],
      unknownParts: ["Lid"],
      cameras: [{ azimuth: 0, elevation: 0 }],
    };
    const { notes } = yield* look({ fit: [plateIds.outline, "Shaft"], hide: ["Lid"] });
    expect(notes).toEqual([
      expect.stringContaining("Lid is not a part"),
      expect.stringMatching(/not known which faces.*"Outline"/),
      expect.stringContaining("no part or feature Shaft"),
      expect.stringContaining("Drew 1 of 4 views"),
    ]);
  }),
);

live(
  "uses the user's turned top for the active message and never falls back to an older view",
  () =>
    Effect.gen(function* () {
      const { look, call, world, asked } = yield* connect();
      const cadView = { azimuth: 90, elevation: 90 };
      world.messages = [{ view: cadView }];
      const view = yield* look({ views: ["user", "top"] });
      expect(view.request.views).toEqual([cadView, "top"]);
      expect(view.caption).toContain("right = -X, up = -Y");
      expect(view.notes.join()).toContain("right = -X, up = -Y");
      // The steer is initially stored as completed, then pending while the provider reads it.
      // A tool call can belong to either message during both phases.
      const other = { azimuth: 90, elevation: -90 };
      for (const steering of ["completed", "pending"] as const) {
        world.messages[1] = { steering, view: other };
        const ambiguous = yield* call({ views: ["user"] });
        expect(ambiguous.isError).toBe(true);
        expect(ambiguous.content[0]?.text).toContain("exact angles");
      }
      expect((yield* look({ views: [other] })).request.views).toEqual([other]);
      // The replacement message is committed before the old provider's interrupt finishes.
      world.messages[1] = { restart: true, view: other };
      world.runStatus = "starting";
      const changing = yield* call({ views: ["user"] });
      expect(changing.isError).toBe(true);
      expect(changing.content[0]?.text).toContain("exact angles");
      world.runStatus = "running";
      expect((yield* look({ views: ["user"] })).request.views).toEqual([other]);
      world.messages[1] = {};
      const none = yield* call({ views: ["user"] });
      expect(none.isError).toBe(true);
      expect(none.content[0]?.text).toContain("no CAD view");
      expect(asked).toHaveLength(3);
    }),
);

live("says where the cameras were only to who passed one", () =>
  Effect.gen(function* () {
    const { look } = yield* connect();
    expect(yield* look()).not.toHaveProperty("cameras");
    expect(yield* look({ views: ["front"] })).not.toHaveProperty("cameras");
    expect(yield* look({ views: ["front", { azimuth: 20, elevation: 10 }] })).toMatchObject({
      cameras: [{ azimuth: 0 }, { azimuth: 0 }],
    });
  }),
);

live("says beside the picture that the part is older than the robot", () =>
  Effect.gen(function* () {
    const { call, edit, world } = yield* connect();
    // Also when something else is said first.
    yield* edit(resize("7 mm"));
    world.lag = "has-work";
    const { notShown, notes } = (yield* call({ onshape: true })).structuredContent;
    expect(notShown).toHaveLength(1);
    expect(notes.join(" ")).toContain("OLDER THAN THE ASSEMBLY");
  }),
);

live("says that there is no shape yet, and what the draft would add", () =>
  Effect.gen(function* () {
    const { call, edit, world } = yield* connect();
    yield* edit(resize("7 mm"));
    world.synced = null;
    const result = yield* call();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("had no parts when it was synced");
    expect(result.content[0]?.text).toContain('Edited "Plate"');
    expect(result.content[0]?.text).toContain("A missing picture does not change a saved edit");
    world.partsWithoutShape = 35;
    const missing = (yield* call()).content[0]?.text;
    expect(missing).toContain("lists 35 parts in this Part Studio and gave no shape");
    expect(missing).not.toContain("had no parts");
  }),
);

live("shows nothing of the last Part Studio for a part that was started here", () =>
  Effect.gen(function* () {
    const { call, draft, startPart, world } = yield* connect();
    // Both shapes are still there, as when they could not be deleted.
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    yield* startPart;
    const result = yield* call();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("this is a new part, only on this computer");
  }),
);

live("waits for an edit that was asked for in the same moment, and not forever", () =>
  Effect.gen(function* () {
    const { look, draft, mirror } = yield* connect();
    const [running, first, second] = [
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
    ];
    /** An edit whose second step waits for `until`. */
    const editing = (until: Deferred.Deferred<void>) =>
      mirror.inSteps(
        mine,
        Deferred.succeed(running, undefined).pipe(
          Effect.andThen(Deferred.await(until)),
          Effect.andThen(draft),
          Effect.flatMap(({ revision }) =>
            mirror.updateDraft(
              { threadId: mine, revision, operations: [remove(plateIds.loft)] },
              "agent",
            ),
          ),
        ),
      );
    const edit = yield* Effect.forkChild(editing(first));
    yield* Deferred.await(running);
    const looking = yield* Effect.forkChild(look({ onshape: true }));
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.succeed(first, undefined);
    const { revision } = yield* Fiber.join(edit);
    expect((yield* Fiber.join(looking)).draftRevision).toBe(revision);

    yield* Effect.forkChild(editing(second));
    const waiting = yield* Effect.forkChild(look({ onshape: true }));
    yield* TestClock.withLive(Effect.sleep("300 millis"));
    yield* TestClock.adjust("46 seconds");
    expect((yield* Fiber.join(waiting)).draftRevision).toBe(revision);
  }),
);

live("answers within a minute, also when the draft itself cannot be read", () =>
  Effect.gen(function* () {
    const { call, world } = yield* connect();
    const asked = yield* Deferred.make<void>();
    world.beforeRead = Effect.andThen(Deferred.succeed(asked, undefined), Effect.never);
    const looking = yield* Effect.forkChild(call());
    yield* Deferred.await(asked);
    yield* TestClock.adjust("55 seconds");
    const result = yield* Fiber.join(looking);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("took too long");
    expect(result.content[0]?.text).toContain("Do not mention the missing picture");
  }),
);

live("tells a thread without a Part Studio what to do", () =>
  Effect.gen(function* () {
    const { call } = yield* connect(empty);
    const result = yield* call();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("cad_read with part or variable");
  }),
);

// Milestones, by the failures 34 to 44 in the lane's list.

const asKept = (draft: CadDraft) =>
  Effect.succeed(rebuilt(draft, undefined, { modelId: `milestone at ${draft.revision}` }));

live("shows a milestone as what it is, and says what changed in the draft since", () =>
  Effect.gen(function* () {
    const { look, edit, draft, world, keep } = yield* connect();
    yield* edit(resize("7 mm"));
    const { revision } = yield* draft;
    yield* keep("Thick plate");
    world.rebuildMilestone = asKept;
    const same = yield* look({ milestone: "Thick plate" });
    expect(same.notes).toEqual([
      `The draft, now at revision ${revision}, has the same features and sizes.`,
    ]);

    yield* edit(resize("9 mm"), remove(plateIds.group));
    const view = yield* look({ milestone: " Thick plate " });
    expect(view.modelId).toBe(`milestone at ${revision}`);
    expect(view.draftRevision).toBe(revision);
    for (const text of [view.shape, view.caption]) {
      expect(text).toMatch(/^MILESTONE "Thick plate", saved .*not the draft as it is now/);
      expect(text).toContain("ONSHAPE HAS NOT CHECKED IT");
    }
    expect(view.caption).toContain("Every change in the milestone is in this picture.");
    // From the milestone's 7 mm, not from the 6 mm in Onshape.
    const { notes } = view;
    expect(notes).toEqual([expect.stringMatching(/^Changed in the draft since.*Edited "Plate"/)]);
    expect(notes[0]).toMatch(/7 mm.*9 mm/);
    expect(notes[0]).toContain('Deleted "Group"');
    expect(notes[0]).not.toContain("6 mm");
    // Blue would say that these changed since.
    expect(view.request.highlight).toEqual([]);
    expect(world.rebuilds).toBe(0);
    expect((yield* draft).revision).toBe(revision + 1);
  }),
);

live("shows the last of two milestones with one name, and lists the names for a wrong one", () =>
  Effect.gen(function* () {
    const { look, call, edit, world, keep } = yield* connect();
    world.rebuildMilestone = asKept;
    const none = yield* call({ milestone: "Frame" });
    expect(none.isError).toBe(true);
    expect(none.content[0]?.text).toContain("none is saved");

    yield* keep("Theirs", other);
    yield* keep("Frame");
    yield* edit(resize("7 mm"));
    const last = yield* keep("Frame");
    yield* keep("Frame with holes");
    yield* look({ milestone: "Frame" });
    expect(world.milestonesBuilt).toEqual([last.milestoneId]);

    const wrong = (yield* call({ milestone: "Theirs" })).content[0]?.text;
    expect(wrong).toContain('no milestone "Theirs"');
    expect(wrong).toContain('"Frame with holes"');
    const both = yield* call({ milestone: "Frame", onshape: true });
    expect(both.isError).toBe(true);
    expect(world.milestonesBuilt).toHaveLength(1);
  }),
);

live("finds what Weaver kept when the user went back, by the name the panel gives it", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world, keep, goBackTo } = yield* connect();
    world.rebuildMilestone = asKept;
    const start = yield* keep("Start");
    yield* edit(resize("7 mm"));
    yield* goBackTo(start);
    yield* edit(resize("9 mm"));
    const { revision } = yield* draft;
    yield* goBackTo(start);

    const view = yield* look({ milestone: "Before going back" });
    // The later of the two.
    expect(view.modelId).toBe(`milestone at ${revision}`);
    expect(view.shape).toMatch(/^MILESTONE "Before going back", saved /);
    expect(view.notes[0]).toMatch(/Edited "Plate".*9 mm.*6 mm/);
    const wrong = (yield* call({ milestone: "Frame" })).content[0]?.text;
    expect(wrong).toContain('Saved, latest last: "Start", "Before going back".');
  }),
);

live("says what is not in a milestone's shape, or why it has none", () =>
  Effect.gen(function* () {
    const { look, call, edit, world, keep, syncFeatures } = yield* connect();
    yield* edit(resize("7 mm"), rename(plateIds.loft, "Long neck"));
    yield* keep("Start");
    world.rebuildMilestone = (draft) => Effect.succeed(rebuilt(draft, plateIds.edges));
    const { caption, notShown } = yield* look({ milestone: "Start" });
    expect(notShown).toEqual([expect.stringContaining('Edited "Neck"')]);
    expect(caption).toContain("NOT SHOWN, 1 milestone change");
    expect(caption).toContain('NOT BUILT, so not in this shape, 3 features: "Slot edges"');
    expect(caption).not.toContain("Every change");

    const stop = { featureId: null, reason: "not-compared", message: "Of an older part." } as const;
    world.rebuildMilestone = (draft) =>
      Effect.succeed(rebuilt(draft, undefined, { stop, modelId: null }));
    yield* TestClock.adjust("1 minute");
    yield* syncFeatures(plate.slice(0, 2));
    const older = yield* call({ milestone: "Start" });
    expect(older.isError).toBe(true);
    expect(older.content[0]?.text).toContain('no shape to show of the milestone "Start"');
    expect(older.content[0]?.text).toContain("Of an older part.");
    // The panel still has the shape from before the sync. For an agent it is no picture of the part.
    world.rebuildMilestone = asKept;
    const seen = yield* call({ milestone: "Start" });
    expect(seen.isError).toBe(true);
    expect(seen.content[0]?.text).toContain("changed in Onshape since this milestone");
  }),
);

live("stops the rebuild of a milestone that takes too long", () =>
  Effect.gen(function* () {
    const { call, world, keep } = yield* connect();
    yield* keep("Start");
    const [asked, ended] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    world.rebuildMilestone = () =>
      Effect.andThen(Deferred.succeed(asked, undefined), Effect.never).pipe(
        Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
      );
    const looking = yield* Effect.forkChild(call({ milestone: "Start" }));
    yield* Deferred.await(asked);
    yield* TestClock.adjust("40 seconds");
    const result = yield* Fiber.join(looking);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("needs too long");
    yield* Deferred.await(ended);
  }),
);

live("counts values in Variable Studios like any other change of the draft", () =>
  Effect.gen(function* () {
    const table = sizes({ span: "80 mm", gap: "4 mm" });
    const { look, draft, world, setValues } = yield* connect(mine, [table]);
    yield* setValues({ span: "120 mm" });
    const old = yield* look({ onshape: true });
    expect(old.modelId).toBe("thread-mine synced");
    expect(old.notShown).toEqual([expect.stringMatching(/^Set #span .*80 mm -> 120 mm$/)]);

    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    const local = yield* look();
    expect(local.modelId).toMatch(/^thread-mine local/);
    expect(local.notShown).toEqual([]);
    expect(local.caption).toBe(`Drawn on this computer, draft revision ${local.draftRevision}.`);
  }),
);

live("compares a milestone's values in Variable Studios and the order of its features", () =>
  Effect.gen(function* () {
    const table = sizes({ span: "80 mm", gap: "4 mm" });
    const world = yield* connect(mine, [table]);
    const { look, edit, setValues, keep } = world;
    world.world.rebuildMilestone = asKept;
    const twin = (featureId: string, after: string): CadOperation => ({
      _tag: "add-feature",
      feature: decodeFeature({ ...plate.at(-1)!, featureId, name: featureId }),
      afterFeatureId: OnshapeFeatureId.make(after),
    });
    yield* edit(twin("FOne", plateIds.group), twin("FTwo", "FOne"));
    yield* setValues({ span: "120 mm" });
    yield* keep("Wide");
    const same = yield* look({ milestone: "Wide" });
    expect(same.notShown).toEqual([]);
    expect(same.caption).toContain("Every change in the milestone is in this picture.");
    expect(same.notes).toEqual([expect.stringContaining("has the same features and sizes")]);

    yield* setValues({ gap: "5 mm" });
    const { notes } = yield* look({ milestone: "Wide" });
    expect(notes[0]).toMatch(/Set #span in Variable Studio "Sizes".*120 mm -> 80 mm/);
    expect(notes[0]).toMatch(/Set #gap in Variable Studio "Sizes".*4 mm -> 5 mm/);

    yield* setValues({ span: "120 mm" });
    yield* edit(remove("FOne"));
    yield* edit(twin("FOne", "FTwo"));
    const moved = yield* look({ milestone: "Wide" });
    expect(moved.notes).toEqual([expect.stringMatching(/: Put features in another order$/)]);
    world.world.problem = "The working file cannot be read.";
    expect((yield* look({ milestone: "Wide" })).notes).toContain(
      "The working file cannot be read.",
    );
  }),
);

live("says that a milestone can follow newer values in Variable Studios than it had", () =>
  Effect.gen(function* () {
    const { look, call, world, keep, syncTables } = yield* connect(mine, [
      sizes({ span: "80 mm" }),
    ]);
    world.rebuildMilestone = asKept;
    yield* TestClock.adjust("1 minute");
    yield* keep("Start");
    expect((yield* look({ milestone: "Start" })).caption).not.toContain(
      "can be newer than the milestone",
    );
    yield* TestClock.adjust("1 minute");
    yield* syncTables([sizes({ span: "100 mm" })]);
    expect((yield* look({ milestone: "Start" })).caption).toContain(
      "can be newer than the milestone",
    );

    // During the rebuild, the picture and the comparison would be of different values.
    world.rebuildMilestone = (draft) =>
      TestClock.adjust("1 second").pipe(
        Effect.andThen(Effect.orDie(syncTables([sizes({ span: "120 mm" })]))),
        Effect.andThen(asKept(draft)),
      );
    const meanwhile = yield* call({ milestone: "Start" });
    expect(meanwhile.isError).toBe(true);
    expect(meanwhile.content[0]?.text).toContain("synced or replaced while");
  }),
);

live("says that a milestone's sketches can follow newer references than it had", () =>
  Effect.gen(function* () {
    // Onshape lists such a constraint without its text, and at times without its ids.
    const queries = [{ queryString: "", deterministicIds: [] }];
    const constraint = { entityId: "c1", parameters: [{ parameterId: "externalSecond", queries }] };
    const features = plate.map((one) =>
      one.featureId === plateIds.outline ? { ...one, constraints: [constraint] } : one,
    );
    const { look, world, keep, syncTables } = yield* connect(mine, [], features);
    world.rebuildMilestone = asKept;
    yield* keep("Start");
    const before = yield* look({ milestone: "Start" });
    expect(before.caption).toContain("Every change in the milestone is in this picture.");
    yield* TestClock.adjust("1 minute");
    yield* syncTables([]);
    const after = yield* look({ milestone: "Start" });
    expect(after.caption).toContain("What sketches refer to by Onshape's ids alone");
  }),
);

live("describes no shape with a milestone that only became readable during its rebuild", () =>
  Effect.gen(function* () {
    const { call, world, keep, syncFeatures } = yield* connect();
    yield* keep("Start");
    yield* TestClock.adjust("1 minute");
    yield* syncFeatures(plate.slice(0, 2));
    world.rebuildMilestone = (draft) =>
      TestClock.adjust("1 second").pipe(
        Effect.andThen(Effect.orDie(syncFeatures(plate))),
        Effect.andThen(asKept(draft)),
      );
    const meanwhile = yield* call({ milestone: "Start" });
    expect(meanwhile.isError).toBe(true);
    expect(meanwhile.content[0]?.text).toContain("synced or replaced while");
  }),
);

live("says when a pick was cleared since a milestone", () =>
  Effect.gen(function* () {
    const { look, edit, world, keep } = yield* connect();
    world.rebuildMilestone = asKept;
    const picking = (deterministicIds: ReadonlyArray<string>) =>
      decodeFeature({
        ...plate.at(-1)!,
        featureId: "FPick",
        name: "Pick",
        parameters: [{ parameterId: "entities", queries: [{ queryString: "", deterministicIds }] }],
      });
    const afterFeatureId = OnshapeFeatureId.make(plateIds.group);
    yield* edit({ _tag: "add-feature", feature: picking(["JHB"]), afterFeatureId });
    yield* keep("Picked");
    yield* edit({ _tag: "update-feature", feature: picking([]) });
    const { notes } = yield* look({ milestone: "Picked" });
    expect(notes).toEqual([expect.stringContaining('Edited "Pick"')]);
  }),
);

live("rebuilds a part that only a value in a Variable Studio makes solid", () =>
  Effect.gen(function* () {
    const { look, draft, world, setValues } = yield* connect(mine, [sizes({ span: "0 mm" })]);
    world.synced = null;
    yield* setValues({ span: "80 mm" });
    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    expect((yield* look()).modelId).toMatch(/^thread-mine local/);
  }),
);

// Uncertain origins cannot suppress the only edited size, turn a filtered
// part into a known omission, or repeat a generic reason beside its names.
live("shows the motor picture when the size may have missed some parts", () =>
  Effect.gen(function* () {
    const { look, draft, world, setValues } = yield* connect(mine, [sizes({ pinGap: "5.5 in" })]);
    yield* setValues({ pinGap: "6.5 in" });
    const result = rebuilt(yield* draft);
    world.savedModelId = result.modelId;
    world.current = {
      rebuilding: null,
      result: {
        ...result,
        modelId: null,
        partly: { modelId: result.modelId!, features: [], made: [], doubtful: [], leftOut: [] },
        coverage: {
          ...result.coverage!,
          sizes: [
            {
              elementId: SIZES,
              name: "pinGap",
              drawn: false,
              uncertainParts: [
                "Belt",
                "Clip 1",
                "Clip 2",
                "Clip 4",
                "Post",
                "Post",
                "Cap",
                "Ring",
                "Rail 1",
                "Rail 2",
              ],
              reason: "Some parts may not show this size yet.",
            },
          ],
        },
      },
    };
    const view = yield* look({ only: ["Part 1"] });
    expect(view.modelId).toBe(result.modelId);
    expect(view.notShown).toEqual([]);
    expect(view.caption).not.toMatch(/Not in this picture|NOT SHOWN/);
    expect(view.notes).toEqual([
      "#pinGap may not show on every part yet: Belt, Clip 1–2, Clip 4, Post (×2), Cap, Ring and 2 more.",
    ]);
  }),
);

// The same plate can have a visible thickness and an unrelated uncertain
// wall edit. Keep the measured warning once, and keep other uncertain parts.
live("reports the unchecked plate thickness shown in the drawing", () =>
  Effect.gen(function* () {
    const { look, draft, world, setValues } = yield* connect(mine, [
      sizes({ wall: "6 in", top: "1 in" }),
    ]);
    yield* setValues({ wall: "7 in", top: "1.25 in" });
    const result = rebuilt(yield* draft);
    const reason = "Plate (lower) is shown at 0.25 in. This thickness couldn’t be checked here.";
    world.savedModelId = result.modelId;
    world.rebuild = Effect.succeed({
      ...result,
      modelId: null,
      partly: { modelId: result.modelId!, features: [], made: [], doubtful: [], leftOut: [] },
      coverage: {
        ...result.coverage!,
        sizes: [
          { elementId: SIZES, name: "wall", drawn: false, uncertainParts: ["Plate (lower)"] },
          {
            elementId: SIZES,
            name: "top",
            drawn: false,
            uncertainParts: ["Plate (lower) (unchecked thickness)", "Clip"],
            reason,
          },
        ],
      },
    });
    const view = yield* look();
    expect(view.notShown).toEqual([]);
    expect(view.caption.split("\n").filter((line) => line === reason)).toEqual([reason]);
    expect(view.notes).toEqual([
      "#wall may not show on every part yet: Plate (lower).",
      "#top may not show on every part yet: Clip.",
      reason,
    ]);
  }),
);

// A partially drawn size alone can justify showing the model. A withheld
// part is different from a visible part still missing a cut or a size.
live("separates partially drawn sizes from omitted bodies and wholly undrawn sizes", () =>
  Effect.gen(function* () {
    const { look, draft, world, setValues } = yield* connect(mine, [
      sizes({ wall: "40 mm", plate: "3 mm", width: "50 mm" }),
    ]);
    yield* setValues({ wall: "45 mm", plate: "6 mm", width: "52 mm" });
    const result = rebuilt(yield* draft);
    const rails = ["Rail 1", "Rail 2"];
    const posts = Array.from({ length: 8 }, (_, i) => "Post " + (i + 1));
    world.savedModelId = result.modelId;
    world.result = {
      partsInShape: 3,
      parts: [
        { partId: "wall", name: "Wall" },
        { partId: "floor", name: "Plate (textured)" },
        { partId: "lid", name: "Lid" },
      ],
    };
    world.rebuild = Effect.succeed({
      ...result,
      modelId: null,
      partly: { modelId: result.modelId!, features: [], made: [], doubtful: [], leftOut: [] },
      coverage: {
        ...result.coverage!,
        sizes: [
          {
            elementId: SIZES,
            name: "wall",
            drawn: false,
            missingParts: rails,
            reason: "These parts do not show the size change: Rail 1, Rail 2",
          },
          {
            elementId: SIZES,
            name: "plate",
            drawn: false,
            missingParts: [...rails, ...posts, "Plate (textured)", "Lid (missing Bore)"],
          },
          {
            elementId: SIZES,
            name: "width",
            drawn: false,
            missingParts: [],
            reason: "No width result",
          },
        ],
      },
    });
    const view = yield* look();
    expect(view.notShown).toEqual([expect.stringContaining("#width")]);
    expect(view.shape).not.toMatch(/#wall|#plate/);
    expect(view.notes).toContain("#plate isn't shown on: Plate (textured), Lid (missing Bore).");
    expect(view.notes).toContain("Left out of this picture, not deleted: Rail 1–2, Post 1–8.");
    expect(view.notes.join(" ")).not.toMatch(/These parts do not show|Rail 1.*Rail 1/);
    expect(view.notes).toContain("No width result");
    world.result = { partsInShape: 3, parts: [{ partId: "wall", name: "Wall" }] };
    world.fullParts = ["Wall", "Lid", "Plate (textured)"].map((name) => ({
      name,
      partId: name,
      shape: name,
    }));
    const filtered = yield* look({ only: ["wall"] });
    expect(filtered.notes).toContain("Left out of this picture, not deleted: Rail 1–2, Post 1–8.");
    expect(filtered.notes.join(" ")).not.toMatch(/Left out.*Floor/);
  }),
);

// A completed drawing reaches the next call as a comparison, even if
// that very call is already describing the same partial picture.
live("cad_view receives the late comparison without repeating its own omissions", () =>
  Effect.gen(function* () {
    const { call, draft, world, setValues } = yield* connect(mine, [sizes({ span: "80 mm" })]);
    const before = yield* draft;
    yield* setValues({ span: "90 mm" });
    const after = yield* draft;
    world.track(before, after);
    const result = rebuilt(after);
    world.savedModelId = result.modelId;
    world.result = { parts: [{ partId: "floor", name: "Floor" }] };
    world.current = {
      rebuilding: null,
      result: {
        ...result,
        modelId: null,
        partly: { modelId: result.modelId!, made: [], doubtful: [], leftOut: [], features: [] },
        coverage: {
          ...result.coverage!,
          sizes: [
            { elementId: SIZES, name: "span", drawn: false, missingParts: ["Floor", "Rail"] },
          ],
        },
      },
    };
    world.fullParts = [{ partId: "floor", name: "Floor", shape: "new" }];
    const reply = yield* call();
    const text = reply.content[0]!.text;
    expect(text).toContain("Changed: Floor");
    expect.soft(text.match(/Left out of this picture/g)).toHaveLength(1);
    expect.soft(text.match(/#span isn't shown on/g)).toHaveLength(1);
    world.track(before, after);
    world.fullParts.push({ partId: "wall", name: "Wall", shape: "old" });
    world.result = { ...world.result, partsInShape: 2 };
    const filtered = (yield* call({ only: ["Floor"] })).content[0]!.text;
    expect(filtered).toContain("Changed: Floor");
    expect(filtered.match(/#span isn't shown on/g)).toHaveLength(1);
    expect(filtered.match(/Rail/g)).toHaveLength(1);
  }),
);

live("uses a current partial file immediately and names the size missing from it first", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world, setValues } = yield* connect(mine, [
      sizes({ span: "80 mm" }),
    ]);
    yield* edit(resize("7 mm"));
    yield* setValues({ span: "120 mm" });
    const result = rebuilt(yield* draft, plateIds.edges);
    world.savedModelId = result.modelId;
    world.current = {
      rebuilding: null,
      result: {
        ...result,
        modelId: null,
        partly: {
          modelId: result.modelId!,
          features: result.features,
          made: [],
          doubtful: [],
          leftOut: [],
        },
        coverage: {
          ...result.coverage!,
          sizes: [{ elementId: SIZES, name: "span", drawn: false, reason: "Unsupported radius" }],
        },
      },
    };
    const view = yield* look();
    expect(world.rebuilds).toBe(0);
    expect(view.modelId).toMatch(/^thread-mine local/);
    expect(view.request.caption[0]?.text).toMatch(/^Not in this picture.*#span/);
    expect(view.shape).toMatch(/^Not in this picture.*#span/);
    expect(view.notes.join()).toContain("Unsupported radius");
    expect(view.notShown).toHaveLength(1);
    // A comparison can withdraw the same revision even while its JPEG is being encoded.
    const partial = world.current.result!;
    world.current = {
      rebuilding: partial.draftRevision,
      result: null,
      partPicture: {
        source: partial.coverage!.source,
        draftRevision: partial.draftRevision,
        modelId: partial.partly!.modelId,
        partly: partial.partly!,
        result: partial,
      },
    };
    world.duringDraw = Effect.sync(() => {
      world.withdrawn = true;
    });
    const reply = yield* call();
    expect(world.withdrawn).toBe(true);
    expect(reply.isError).toBe(true);
    expect(reply.content[0]?.text).toContain("withdrawn");

    // A retained Studio picture can still be readable when the full rebuild takes over.
    world.withdrawn = false;
    world.duringDraw = Effect.sync(() => {
      world.current = { rebuilding: null, result: { ...result, modelId: "full" } };
    });
    const replaced = yield* call();
    expect(replaced.isError).toBe(true);
    expect(replaced.content.map(({ type }) => type)).toEqual(["text"]);
  }),
);

live("withholds a saved preview replaced during drawing at the same revision", () =>
  Effect.gen(function* () {
    const { call, look, edit, draft, world, asked } = yield* connect();
    yield* edit(resize("7 mm"));
    const now = yield* draft;
    const strict = rebuilt(now);
    const preview = rebuilt(now, undefined, {
      modelId: null,
      stop: { featureId: null, reason: "not-compared", message: "Still rebuilding." },
      partly: {
        bodyPreview: true,
        modelId: "interim",
        features: strict.features,
        made: [],
        doubtful: [],
        leftOut: [],
      },
    });
    world.current = { rebuilding: strict.draftRevision, result: preview };
    world.savedModelId = preview.partly!.modelId;
    // The model store changes before the rebuild publishes its final state.
    world.duringDraw = Effect.sync(() => {
      world.savedModelId = strict.modelId;
    });
    const reply = yield* call();
    expect(asked[0]?.modelId).toBe("interim");
    expect(reply.isError).toBe(true);
    expect(reply.content.map(({ type }) => type)).toEqual(["text"]);
    world.current = { rebuilding: null, result: strict };
    expect((yield* look()).modelId).toBe(strict.modelId);
    expect(world.rebuilds).toBe(0);
  }),
);

live("rejects stale, unknown and other-table evidence and never draws an estimate", () =>
  Effect.gen(function* () {
    const { call, draft, world, setValues, asked } = yield* connect(mine, [
      sizes({ span: "80 mm" }),
    ]);
    yield* setValues({ span: "120 mm" });
    const now = yield* draft;
    const { coverage, ...result } = rebuilt(now);
    const source = now.manifest!.source;
    world.current = {
      rebuilding: now.revision,
      result: null,
      estimate: {
        source,
        draftRevision: now.revision,
        modelId: "estimate",
        baseModelId: "base",
        relativeUrl: "/not-a-file",
        byteLength: 100,
      },
    };
    for (const wrong of [
      result,
      { ...result, coverage: { source, features: [], sizes: [] } },
      { ...result, coverage: { ...coverage!, source: { ...source, microversionId: EARLIER } } },
      {
        ...result,
        coverage: {
          ...coverage!,
          sizes: [{ elementId: OnshapeElementId.make("b".repeat(24)), name: "span", drawn: true }],
        },
      },
    ]) {
      world.rebuild = Effect.succeed(wrong);
      const reply = yield* call();
      expect(reply.isError).toBe(true);
      expect(reply.content[0]?.text).toContain("onshape");
      expect(asked).toHaveLength(0);
    }
  }),
);
live("withholds the finished picture if the draft changes while drawing", () =>
  Effect.gen(function* () {
    const { call, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    world.rebuild = Effect.succeed(rebuilt(yield* draft));
    world.duringDraw = edit(resize("8 mm")).pipe(Effect.asVoid, Effect.orDie);
    const reply = yield* call();
    expect(reply.isError).toBe(true);
    expect(reply.content[0]?.text).toContain("edited");
  }),
);

live("withholds a checked picture if the branch is discarded while drawing", () =>
  Effect.gen(function* () {
    const { call, edit, draft, world } = yield* connect();
    yield* edit(resize("7 mm"));
    const checked = checkedBatch(yield* draft);
    world.branch = CHECKED;
    world.duringDraw = Effect.sync(() => {
      world.batch = { ...checked, state: { _tag: "discarded", mayBeInMain: false } };
    });
    for (const onshape of [false, true]) {
      world.batch = checked;
      const reply = yield* call({ onshape });
      expect(reply.isError).toBe(true);
      expect(reply.content[0]?.text).toContain("branch");
    }
  }),
);

live("after the last edit is undone only an explicit comparison shows the checked branch", () =>
  Effect.gen(function* () {
    const { look, draft, edit, world } = yield* connect();
    yield* edit(resize("7 mm"));
    world.batch = checkedBatch(yield* draft);
    world.branch = CHECKED;
    yield* edit(resize("6 mm"));
    expect((yield* look()).modelId).toBe("thread-mine synced");
    expect((yield* look({ onshape: true })).modelId).toBe("thread-mine batch");
    expect(world.rebuilds).toBe(0);
  }),
);

// The new wall size drew, but the mirror disappeared. The panel kept its
// earlier picture. Its coverage, not the worker's, describes those pixels.
live("shows the retained mirror and labels the new wall size missing", () =>
  Effect.gen(function* () {
    const { look, call, edit, draft, world, setValues, asked } = yield* connect(mine, [
      sizes({ wall: "6 in" }),
    ]);
    yield* edit({
      _tag: "add-feature",
      afterFeatureId: OnshapeFeatureId.make(plateIds.edges),
      feature: decodeFeature({
        btType: "BTMFeature-134",
        featureId: "mirror",
        featureType: "mirror",
        name: "Mirror plate",
        parameters: [],
      }),
    });
    const prior = rebuilt(yield* draft);
    yield* setValues({ wall: "7 in" });
    const now = yield* draft;
    const rejected = rebuilt(now, "mirror");
    world.savedModelId = rejected.modelId;
    const retained = {
      modelId: prior.modelId!,
      draftRevision: prior.draftRevision,
      coverage: {
        ...prior.coverage!,
        sizes: [{ elementId: SIZES, name: "wall", drawn: false }],
      },
    };
    world.current = { rebuilding: null, result: rejected, retained };
    const seen = yield* look();
    expect(seen.modelId).toBe(prior.modelId);
    expect(seen.shape).toContain("revision " + prior.draftRevision);
    expect(seen.draftRevision).toBe(now.revision);
    expect(seen.request.caption[0]?.text).toContain("#wall");
    expect(seen.notShown).toHaveLength(1);
    expect(seen.notes.join()).not.toContain("This pick finds nothing");
    expect(world.rebuilds).toBe(0);
    expect((yield* look({ onshape: true })).modelId).toBe("thread-mine synced");
    world.duringDraw = Effect.sync(() => {
      world.current = { rebuilding: null, result: rebuilt(now) };
    });
    const withdrawn = yield* call();
    expect(withdrawn.isError).toBe(true);
    expect(withdrawn.content[0]?.text).toContain("withdrawn");
    expect(asked.map((a) => a.modelId)).not.toContain(rejected.modelId);
    expect((yield* look()).modelId).toBe(rejected.modelId);
  }),
);
