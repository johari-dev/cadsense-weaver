// oxlint-disable effecttsgo/node-builtin-import -- reads recorded lists from a local folder
import { shapeFrom } from "../../../cad/pictures/localShape.ts";
import * as NodeFS from "node:fs";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type CadBatch,
  CadBatchId,
  type CadBatchState,
  type CadDraft,
  type CadDraftPreview,
  type CadDraftVerdict,
  type CadLocalResult,
  CadRequestError,
  type CadModelHeader,
  type CadOperation,
  type CadShapeCheck,
  EnvironmentId,
  MessageId,
  OnshapeElementId,
  type OnshapeFeature,
  OnshapeFeatureId,
  OnshapeMicroversionId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as CadAssemblies from "../../../cad/assembly/CadAssemblies.ts";
import * as CadPlacedParts from "../../../cad/assembly/CadPlacedParts.ts";
import * as OnshapeBridge from "../../../cad/OnshapeBridge.ts";
import * as CadBatches from "../../../cad/batch/CadBatches.ts";
import * as CadLocalRebuilds from "../../../cad/local/CadLocalRebuilds.ts";
import { inverseBodies } from "../../../cad/local/inverseBodies.ts";
import { makeOnshapeShape } from "../../../cad/local/onshapeShape.testkit.ts";
import * as CadPartAndRobot from "../../../cad/assembly/CadPartAndRobot.ts";
import * as CadPlacedDrawing from "../../../cad/assembly/CadPlacedDrawing.ts";
import { draftBodies } from "../../../cad/assembly/draftBodies.ts";
import { cadModelPath } from "../../../cad/models/modelPath.ts";
import { joinParts, readShapeFile } from "../../../cad/models/joinParts.ts";
import { withPartDetails } from "../../../cad/models/partLooks.ts";
import { writeModelFile } from "../../../cad/models/writeModelFile.ts";
import { readModelHeader } from "../../../cad/models/readModelHeader.ts";
import * as CadRequests from "../../../cad/mirror/CadRequests.ts";
import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import { diffFeatures } from "../../../cad/mirror/featureList.ts";
import * as CadModels from "../../../cad/models/CadModels.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as UserWords from "./userWords.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { lengthOf, parseExpression } from "./expression.ts";
import { partChangeLines } from "./partChanges.ts";
import { inputsOf } from "./feature.ts";
import { noAssembly, importParts } from "./localCopies.testkit.ts";
import * as CadLoaded from "./loaded.ts";
import {
  blocks,
  guide,
  pulley,
  packedPick,
  plate,
  plateIds,
  plateSketch,
  unbuilt,
} from "./plate.testkit.ts";
import bracket from "./fixtures/bracket.json" with { type: "json" };

// Every call goes through the MCP server's HTTP route with an issued credential.
const ids = {
  width: "FXgBGO8gfl9rvYX_0",
  thickness: "F5AxEyxIiaK465S_0",
  baseSketch: "FHIszZEKPYqDKG0_0",
  base: "Fu0xCdVJqnUeu0z_0",
  bossSketch: "F0e6NETG1EIktxA_1",
  boss: "FY8eGwEqn96FmJ0_1",
  drill: "FjZZIk1ESGFtWuJ_1",
  borePoint: "FO5J1NMFuyJMHAK_1",
  bore: "FXEi5JvwYdi27Gf_1",
} as const;

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");
const environmentId = EnvironmentId.make("environment-cad-tools");
const layerSessions = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(NodeCrypto.layer),
);

interface Problem {
  readonly featureId: string;
  readonly feature: string;
  readonly input: string;
  readonly problem: string;
  readonly fix: string;
}
interface Result {
  readonly restore?: number;
  readonly revision: number;
  readonly preview?: readonly string[];
  readonly partStudio?: string;
  readonly failedInOnshape?: ReadonlyArray<string>;
  readonly features?: ReadonlyArray<string>;
  readonly variables?: ReadonlyArray<string>;
  readonly feature?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  readonly usedBy?: ReadonlyArray<string>;
  readonly nextCursor?: number | null;
  readonly changes: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<Problem>;
  readonly rebuilt: ReadonlyArray<string>;
  readonly sent?: ReadonlyArray<string>;
  readonly parts: ReadonlyArray<string>;
  readonly notChecked?: ReadonlyArray<string>;
  readonly notNamed?: ReadonlyArray<string>;
  readonly sketches?: string;
  readonly userSaid?: string;
  readonly warning?: string;
}

/** The server with `features` imported into this thread, null for none, and an agent's calls there. */
const connect = Effect.fn("connect")(function* (
  features: unknown,
  variableTables: Parameters<typeof importParts>[1] = [],
  robot?: CadAssemblies.CadAssemblies["Service"]["read"],
  syncedFile?: Uint8Array,
) {
  const copies = yield* importParts(
    new Map([[other, plate], ...(features === null ? [] : [[mine, features] as const])]),
    variableTables,
    !!syncedFile,
  );
  const { mirror } = copies;
  /** Each thread's draft as it was after the last call. */
  const drafts = new Map<ThreadId, CadDraft>();
  const look = Effect.gen(function* () {
    for (const threadId of features === null ? [other] : [mine, other])
      drafts.set(threadId, yield* mirror.readDraft({ threadId }));
  });
  yield* look;
  const sessions = yield* Layer.build(layerSessions);
  const newAgent = Effect.map(
    Context.get(sessions, McpSessionRegistry.McpSessionRegistry).issue({
      threadId: mine,
      providerInstanceId: ProviderInstanceId.make("codex"),
    }),
    ({ config }) => config.authorizationHeader,
  );
  let authorization = yield* newAgent;
  const onshapeShape = yield* makeOnshapeShape(mirror);
  const config = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-cad-tools-" }),
  );
  const { stateDir } = Context.get(config, ServerConfig.ServerConfig);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .makeDirectory(path.join(stateDir, "cad-models"), { recursive: true })
    .pipe(Effect.orDie);
  const syncedPath = path.join(stateDir, "synced.cadm");
  if (syncedFile) yield* fs.writeFile(syncedPath, syncedFile).pipe(Effect.orDie);
  /** How the part stands to the robot. Brings it up to date first where the real one could. */
  let lag: Effect.Effect<CadPartAndRobot.PartLag | null> = Effect.succeed(null);
  let localRevision: number | null = null;
  /** Holds the end of a rebuild. */
  let beforeRebuilt: Effect.Effect<void> = Effect.void;
  /** What the user sent last. */
  let batch: CadBatch | null = null;
  const scheduled: number[] = [];
  let picture = (result: CadLocalResult) => result;
  let rebuilding = false;
  let verdict: CadDraftVerdict | null = null;
  const finished = yield* Queue.unbounded<number>();
  let build: Effect.Effect<CadLocalResult> = Effect.die("No local rebuild service.");
  let afterSave: Effect.Effect<void> = Effect.void;
  let clicked: CadDraft | undefined;
  /** Of the last shape that this computer made. */
  let shape: Pick<CadModelHeader, "parts" | "meshes" | "bodyQueries"> | null = null;
  let shapeId: string | null = null;
  let isDiskFull = false;
  /** The file of the last rebuild cannot be read. The real one only logs that. */
  let isShapeLost = false;
  /** The last sync can supply names for an unedited part without a drawing. */
  let synced: Pick<CadModelHeader, "parts" | "meshes"> | null = null;
  /** Holds what a rebuild looks up before it starts, which nothing can interrupt. */
  let beforeStart: Effect.Effect<void> = Effect.void;
  let beforeCaller: Effect.Effect<void> = Effect.void;
  /** What is stored of the chat, null for what the store itself has. */
  let stored: object | null = null;
  /** There is one more body, and nobody knows which feature made it. */
  let hasStray = false;
  let beforeBodies: Effect.Effect<void> = Effect.void;
  /** Has one for each time that a call looks for edits that still run. */
  const looksForEdits = yield* Queue.unbounded<void>();
  const bodiesNow = ({ threadId }: { readonly threadId: ThreadId }, from = () => shape) =>
    Effect.suspend(() => beforeBodies).pipe(
      Effect.andThen(mirror.readDraft({ threadId })),
      Effect.map(({ workingFeatures, historySince }) => {
        const order = workingFeatures.map(({ featureId }) => featureId);
        const header = from();
        const bodies = header === null ? [] : draftBodies(header, order, historySince);
        const stray = bodies.slice(0, 1).map((body) => ({ ...body, name: "Stray", part: null }));
        return hasStray ? [...bodies, ...stray] : bodies;
      }),
    );
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(McpHttpServer.layerCadToolkit, CadLoaded.loadedTools).pipe(
      Layer.updateService(CadAssemblies.CadAssemblies, (service) =>
        robot ? { ...service, read: robot } : service,
      ),
      Layer.provide(noAssembly),
      Layer.provide(
        Layer.succeed(CadPlacedParts.CadPlacedParts)(
          {} as CadPlacedParts.CadPlacedParts["Service"],
        ),
      ),
      Layer.provide(
        Layer.succeed(OnshapeBridge.OnshapeBridge)({
          session: Stream.empty,
          call: () => Effect.die("unexpected"),
        }),
      ),
      Layer.updateService(CadLocalRebuilds.CadLocalRebuilds, (local) => ({
        ...local,
        current: (...args) =>
          local.current(...args).pipe(
            Effect.map((state) =>
              state.result
                ? {
                    ...state,
                    result: picture(state.result),
                    ...(rebuilding && { rebuilding: state.result.draftRevision }),
                  }
                : state,
            ),
          ),
        rebuild: (...args) =>
          isDiskFull
            ? Effect.fail(new CadRequestError({ reason: "storage-failed" }))
            : local.rebuild(...args).pipe(
                Effect.map(picture),
                Effect.tap((result) => Queue.offer(finished, result.draftRevision)),
              ),
      })),
      Layer.provide(
        // The real engine. Only where the models are kept is stood in for.
        CadLocalRebuilds.layer.pipe(
          Layer.tap((services) =>
            Effect.sync(() => {
              const local = Context.get(services, CadLocalRebuilds.CadLocalRebuilds);
              build = local.rebuild({ threadId: mine }).pipe(Effect.orDie);
            }),
          ),
          Layer.provide(
            Layer.succeed(CadModels.CadModels)({
              read: () => Effect.die("unused"),
              save: () => Effect.die("unused"),
              keepPreview: () => Effect.die("unused"),
              syncedCopies: () => Effect.succeed([]),
              adoptSynced: () => Effect.die("unused"),
              noteFaceMakers: () => Effect.die("unused"),
              lookBatch: () => Effect.die("unused"),
              dropBatch: () => Effect.void,
              dropSynced: () => Effect.void,
              saveLocal: ({ source, modelPath }) =>
                Effect.gen(function* () {
                  yield* beforeRebuilt;
                  if (source._tag === "local") localRevision = source.draftRevision;
                  shapeId = source.modelId;
                  yield* fs
                    .copyFile(modelPath, cadModelPath(path, stateDir, source.modelId))
                    .pipe(Effect.orDie);
                  shape = yield* readModelHeader(modelPath).pipe(
                    Effect.provide(NodeServices.layer),
                    Effect.orDie,
                  );
                  return true;
                }),
              keptMilestone: () => Effect.succeed(null),
              noteDraftShape: () => Effect.void,
              keptChanges: Stream.empty,
              keptMilestones: () => Effect.succeed(new Set()),
              // Without a solid there is no shape any more, as in the real one.
              dropLocal: () => Effect.sync(() => void (shape = null)),
              shapesOf: (threadId) =>
                Effect.map(
                  Effect.andThen(
                    Effect.suspend(() => beforeStart),
                    syncedFile ? Effect.succeed(syncedPath) : onshapeShape(threadId),
                  ),
                  (onshapePath) => ({
                    onshapePath,
                    synced: "same",
                    storedAt: null,
                    partsWithoutShape: 0,
                    localRevision,
                    milestoneId: null,
                  }),
                ),
            }),
          ),
          Layer.provide(Layer.succeedContext(config)),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(
        Layer.succeed(CadBatches.CadBatches)({
          sync: () => Effect.die("unused"),
          watchDraft: () => Stream.die("A tool must never open the panel."),
          previewStatus: () => Stream.die("A tool must never subscribe to the preview."),
          checkDraft: ({ draftRevision }) =>
            Effect.sync(() => {
              scheduled.push(draftRevision);
            }),
          currentVerdict: ({ threadId, draftRevision }) =>
            Effect.suspend(() => {
              expect(threadId).toBe(mine);
              if (draftRevision !== undefined)
                return Effect.succeed(verdict?.draftRevision === draftRevision ? verdict : null);
              return verdict
                ? mirror.readDraft({ threadId }).pipe(
                    Effect.map(({ revision }) =>
                      verdict?.draftRevision === revision ? verdict : null,
                    ),
                    Effect.orElseSucceed(() => null),
                  )
                : Effect.succeed(null);
            }),
          previewFor: () => Stream.die("No assembly preview in a tool call."),
          betweenActions: (_, work) => work,
          latest: () => Stream.sync(() => batch),
          lastSend: () =>
            Effect.sync(() =>
              batch && clicked?.manifest
                ? {
                    batch,
                    accountId: clicked.manifest.accountId,
                    variableStudios: clicked.variableStudios,
                    tabs: [{ ...clicked, plan: batch.plan }],
                  }
                : null,
            ),
          setTarget: () => Effect.die("unused"),
          apply: () => Effect.die("An agent never sends anything."),
          merge: () => Effect.die("An agent never merges."),
          checkMerge: () => Effect.die("unused"),
          stopSend: () => Effect.die("unused"),
          discard: () => Effect.die("unused"),
        }),
      ),
      Layer.provide(
        Layer.succeed(CadPlacedDrawing.CadPlacedDrawing)({
          // Asks for a rebuild of its own, which can fail.
          bodiesAt: (input) => bodiesNow(input, () => (isDiskFull ? synced : (shape ?? synced))),
          bodiesIn: ({ result, includeSynced, ...input }) =>
            result.modelId === null && includeSynced && result.stop
              ? bodiesNow(input, () => synced)
              : result.modelId === null || result.modelId !== shapeId || isShapeLost
                ? Effect.succeed([])
                : bodiesNow(input),
          bodies: () => Effect.die("unused"),
          inDraft: () => Effect.die("unused"),
          mateTargets: () => Effect.die("unused"),
          whereabouts: () => Effect.die("unused"),
          draw: () => Effect.die("unused"),
          latestDraft: () => Effect.die("unused"),
          withDraft: (_, results) => results,
          follow: () => Stream.die("unused"),
        }),
      ),
      Layer.provide(
        Layer.succeed(CadMirror.CadMirror)({
          ...mirror,
          updateDraft: (...args) => mirror.updateDraft(...args).pipe(Effect.tap(() => afterSave)),
          settled: (input) =>
            Effect.andThen(Queue.offer(looksForEdits, undefined), mirror.settled(input)),
        }),
      ),
      Layer.provide(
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
          partLag: () => Effect.suspend(() => lag),
          partStatus: () => Stream.die("unused"),
        }),
      ),
      Layer.provide(UserWords.layer),
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (...asked) =>
                Effect.suspend(() =>
                  stored === null
                    ? real.getThreadRecords(...asked)
                    : Effect.succeed(stored as never),
                ),
            }),
          ),
        ).pipe(Layer.provide(McpToolAccessTestkit.liveThreads(Effect.suspend(() => beforeCaller)))),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.succeedContext(sessions)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      HttpClientRequest.setHeader(request, "authorization", authorization),
    ),
  );
  const post = (method: string, params: object, headers: Record<string, string> = {}) =>
    http.post("/mcp", {
      headers: { accept: "application/json, text/event-stream", ...headers },
      body: HttpBody.text(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        "application/json",
      ),
    });
  const open = Effect.map(
    post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cad-tools-test", version: "1.0.0" },
    }),
    ({ headers }) => ({
      "mcp-session-id": headers["mcp-session-id"] ?? "",
      "mcp-protocol-version": "2025-06-18",
    }),
  );
  let session = yield* open;
  const request = (method: string, params: object) =>
    post(method, params, session).pipe(Effect.flatMap((response) => response.json));
  const raw = (name: string, args: object) =>
    Effect.map(
      request("tools/call", { name, arguments: args }).pipe(Effect.tap(look)),
      (body) =>
        body as unknown as {
          /** Set instead of a result when the arguments do not fit the tool. */
          readonly error?: { readonly message: string };
          readonly result?: {
            readonly isError?: boolean;
            readonly structuredContent: Result;
            readonly content: ReadonlyArray<{ readonly text: string }>;
          };
        },
    );
  return {
    drafts,
    copies,
    /** From here on, another agent works in the same thread. */
    handOver: Effect.gen(function* () {
      authorization = yield* newAgent;
      session = yield* open;
    }),
    show: (state: CadDraftPreview | null) =>
      Effect.sync(() => {
        verdict =
          state?._tag === "failed"
            ? {
                _tag: "disagrees",
                draftRevision: state.draftRevision,
                causes: state.problems.map((problem) => ({ _tag: "failed", problem })),
              }
            : null;
      }),
    scheduled,
    picture: (change: typeof picture, inProgress = false) => {
      picture = change;
      rebuilding = inProgress;
    },
    judge: (state: CadDraftVerdict) => void (verdict = state),
    build,
    finished: Queue.take(finished),
    afterSave: (next: Effect.Effect<void>) => void (afterSave = next),
    looksForEdits,
    stands: (next: typeof lag) => void (lag = next),
    holdRebuild: () => void (beforeRebuilt = Effect.never),
    holdStart: (next: Effect.Effect<void>) => void (beforeStart = next),
    /** From here on, Onshape has the shape that this computer made last. */
    syncShape: () => void (synced = shape),
    drawnParts: () => shape?.parts ?? [],
    drawnQueries: () => shape?.bodyQueries,
    savePicture: (id: string, bytes: Uint8Array) =>
      fs.writeFile(cadModelPath(path, stateDir, id), bytes).pipe(Effect.orDie),
    fillDisk: () => void (isDiskFull = true),
    loseShape: (next: boolean) => void (isShapeLost = next),
    addStray: () => void (hasStray = true),
    /** Runs each time somebody asks which bodies there are. */
    beforeBodies: (next: Effect.Effect<void>) => void (beforeBodies = next),
    /** The chat is stored like this from here on. */
    store: (next: object) => void (stored = next),
    slowCaller: () => void (beforeCaller = TestClock.withLive(Effect.sleep("250 millis"))),
    /** The user sends something, or it gets further. */
    send: (next: CadBatch) => {
      if (next.batchId !== batch?.batchId) clicked = drafts.get(mine);
      batch = next;
    },
    history: mirror.readHistory({ threadId: mine }),
    editAsUser: (operations: ReadonlyArray<CadOperation>) =>
      copies.editAsUser(mine, operations).pipe(Effect.andThen(look)),
    request,
    call: (name: string, args: object = {}) =>
      Effect.map(raw(name, args), ({ result, error }) => {
        if (!result || result.isError === true)
          throw new Error(`${name} failed: ${error?.message ?? result?.content[0]?.text}`);
        return result.structuredContent;
      }),
    refusal: (name: string, args: object = {}) =>
      Effect.map(raw(name, args), ({ result, error }) => {
        expect(result === undefined || result.isError).toBe(true);
        if (error) return error.message;
        const failure: { readonly message: string } = JSON.parse(result?.content[0]?.text ?? "");
        return failure.message;
      }),
  };
});

type Services = Effect.Services<ReturnType<typeof connect>>;
const inScope = <A, E>(test: Effect.Effect<A, E, Services>) =>
  Effect.scoped(test).pipe(Effect.provide(NodeHttpServer.layerTest));
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, Services>) =>
  it.effect(name, () => inScope(test()));

const featureIn = (drafts: ReadonlyMap<ThreadId, CadDraft>, featureId: string): OnshapeFeature => {
  const feature = drafts.get(mine)?.workingFeatures.find((item) => item.featureId === featureId);
  if (!feature) throw new Error(`${featureId} is not in the draft`);
  return feature;
};

const quantity = (parameterId: string, expression: string) => ({
  btType: "BTMParameterQuantity-147",
  parameterId,
  expression,
});
const query = (parameterId: string, queryString: string) => ({
  btType: "BTMParameterQueryList-148",
  parameterId,
  queries: [{ btType: "BTMIndividualQuery-138", queryString }],
});
const update = (featureId: string, ...parameters: ReadonlyArray<object>) => ({
  action: "update",
  featureId,
  changes: { parameters },
});

// A rebuild can make the very same drawing again. Compare adjacent files, even
// when the second edit only renames a feature. A late answer belongs to one caller
// and revision, and a doubtful part cannot be counted as unchanged.
live("cad_edit compares the drawing to the one immediately before each edit", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.build;
    const first = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(ids.thickness, quantity("lengthValue", "14 mm"))],
    });
    expect(first.rebuilt.join(" ")).toContain("Changed:");
    const second = yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: [{ action: "update", featureId: ids.bore, changes: { name: "Renamed bore" } }],
    });
    expect(second.rebuilt).toContain("Nothing changed in the drawing.");
    expect(second.rebuilt.join(" ")).not.toContain("cad_check");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("quoted draft revisions keep the same edit, stale and milestone checks", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const edits = [update(ids.width, quantity("lengthValue", "96 mm"))];
    const saved = yield* agent.call("cad_edit", { revision: "1", edits });
    expect(saved.revision).toBe(2);
    expect(saved.changes.join(" ")).toContain("96 mm");
    expect(yield* agent.refusal("cad_edit", { revision: "1", edits })).toMatch(/draft changed/i);
    expect(yield* agent.call("cad_milestone", { revision: "2", name: "Wider" })).toMatchObject({
      saved: "Wider",
    });
  }),
);

live(
  "bad revisions and assembly-only arguments identify the input without changing the draft",
  () =>
    Effect.gen(function* () {
      const agent = yield* connect(bracket.features);
      const edits = [update(ids.width, quantity("lengthValue", "96 mm"))];
      for (const revision of [" ", "-1", "1.5", "1e0", "9007199254740993", "Awrong"]) {
        expect(yield* agent.refusal("cad_edit", { revision, edits })).toMatch(
          /revision.*whole number/i,
        );
      }
      expect(yield* agent.refusal("cad_edit", { revision: "1", part: "Bracket", edits })).toMatch(
        /part.*assembly/i,
      );
      expect(yield* agent.call("cad_read", { variable: "width" })).toEqual(
        yield* agent.call("cad_read", { search: "width" }),
      );
      expect((yield* agent.call("cad_read")).revision).toBe(1);
    }),
);

live("says that a part started here is not in Onshape, and works on it like any other", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.copies.mirror.startPart({ threadId: mine }, "user");
    const variable = bracket.features.find(({ featureId }) => featureId === ids.thickness);
    const asked = agent.copies.calls.length;
    const empty = yield* agent.call("cad_read");
    expect(empty.partStudio).toMatch(/^New part, 0 features, .*not in Onshape/);
    expect(empty).toMatchObject({ features: [], failedInOnshape: [], variables: [] });

    const { revision } = yield* agent.call("cad_edit", {
      revision: empty.revision,
      edits: [
        {
          action: "add",
          feature: { ...variable, featureId: "new-thickness" },
        },
      ],
    });
    const checked = yield* agent.call("cad_check");
    expect(checked.problems).toEqual([]);
    expect(checked.notChecked).toBeUndefined();
    const read = yield* agent.call("cad_read");
    expect(read.revision).toBe(revision);
    expect(read.features).toHaveLength(1);
    expect(agent.copies.calls).toHaveLength(asked);
  }),
);

// Failures this guards against: the context is shortened in the middle of a turn, and the agent goes on without what the
// user wrote. It gets it with every answer. An edit that is saved looks failed, because the chat cannot be read.
live("gives the user's earlier words once, after the context was shortened within a turn", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const chat = (shortened: string) => ({
      thread: { id: mine },
      runs: [{ id: "run", ordinal: 1, status: "running" }],
      providerThreads: [{ id: "root", appThreadId: mine, ownerNodeId: null }],
      turnItems: [
        {
          type: "user_message",
          id: "said",
          runId: "run",
          ordinal: 1,
          status: "completed",
          messageId: "said",
          createdBy: "user",
          attachments: [],
          text: "Keep 1/2 in clear at the edge",
        },
        {
          type: "compaction",
          id: shortened,
          status: "completed",
          runId: "run",
          ordinal: 2,
          providerThreadId: "root",
          providerTurnId: "turn",
        },
      ],
    });
    const { revision, userSaid } = yield* agent.call("cad_read");
    expect(userSaid).toBeUndefined();
    agent.store(chat("first"));
    const edits = [{ action: "update", featureId: ids.thickness, changes: { suppressed: true } }];
    const edited = yield* agent.call("cad_edit", { revision, edits });
    expect(edited.userSaid).toContain("(1) Keep 1/2 in clear at the edge");
    expect((yield* agent.call("cad_read")).userSaid).toBeUndefined();
    agent.store(chat("second"));
    expect((yield* agent.call("cad_check")).userSaid).toContain("Keep 1/2 in clear");
    // Not as it should be stored.
    agent.store({});
    const again = [{ action: "update", featureId: ids.thickness, changes: { suppressed: false } }];
    const saved = yield* agent.call("cad_edit", { revision: edited.revision, edits: again });
    expect(saved.changes).toBeDefined();
    expect((yield* agent.call("cad_read")).revision).toBe(saved.revision);
  }),
);

live("reads and edits a part only as new as the robot, or says that it is older", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { revision } = yield* agent.call("cad_read");
    const edits = [{ action: "update", featureId: ids.thickness, changes: { suppressed: true } }];
    const older = /OLDER THAN THE ASSEMBLY/;
    // It could not be brought up to date, so everything says so. Work on it goes on.
    agent.stands(Effect.succeed("has-work"));
    expect((yield* agent.call("cad_read")).warning).toMatch(older);
    expect((yield* agent.call("cad_read", { featureId: ids.thickness })).warning).toMatch(older);
    expect((yield* agent.call("cad_check")).notChecked?.[0]).toMatch(older);
    const edited = yield* agent.call("cad_edit", { revision, edits });
    expect(edited.warning).toMatch(older);
    // A refresh may start or fail while preparing an edit. Only the draft revision decides.
    let latest = edited.revision;
    for (const lag of ["being-read", "not-read"] as const) {
      agent.stands(Effect.succeed(lag));
      expect((yield* agent.call("cad_read")).warning).toMatch(older);
      const saved = yield* agent.call("cad_edit", {
        revision: latest,
        edits: [
          {
            action: "update",
            featureId: ids.thickness,
            changes: { suppressed: lag === "not-read" },
          },
        ],
      });
      expect(saved.warning).toMatch(older);
      expect(saved.warning).not.toMatch(/before you go on/);
      expect(saved.revision).toBeGreaterThan(latest);
      latest = saved.revision;
    }
    const again = { revision: edited.revision, edits };
    // Brought up to date first, it has another revision than the one the agent read.
    const rest = bracket.features.slice(0, -1);
    agent.stands(
      agent.copies
        .syncFeatures(mine, rest)
        .pipe(Effect.orDie, Effect.andThen(Effect.succeed(null))),
    );
    const newest = yield* agent.call("cad_read");
    expect(newest.features).toHaveLength(rest.length);
    expect(newest).not.toHaveProperty("warning");
    agent.stands(Effect.succeed(null));
    expect(yield* agent.refusal("cad_edit", again)).toMatch(/draft changed/i);
  }),
);

const refusedPreview = {
  _tag: "failed",
  draftRevision: 1,
  problems: [
    {
      featureId: OnshapeFeatureId.make("round"),
      featureType: "fillet",
      name: "Round corners",
      status: "ERROR",
      reason: "Radius too large",
      parameterId: "radius",
      brokenBefore: false,
      operationIndex: 0,
    },
  ],
} as const;

live("the next CAD call reports a failed preview separately from the last sync", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.show(refusedPreview);
    const answer = yield* agent.call("cad_read", { featureId: plateIds.plate });
    expect(answer.preview?.join(" ")).toMatch(
      /Onshape.*Round corners.*round.*radius.*Radius too large/,
    );
    expect(answer.preview?.join(" ")).not.toContain("cad_check");
    const edited = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(edited.revision).toBe(2);
    expect(edited.preview).toBeUndefined();
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
    expect((yield* agent.call("cad_check")).preview).toBeUndefined();
  }),
);

// A pending check can hold the turn, an old picture can pass for this edit, and concurrent
// calls can both report the same problem. A cancelled or successful preview says nothing.
live("a late refusal reaches just one of two concurrent calls", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.show(refusedPreview);
    const answers = yield* Effect.all([agent.call("cad_check"), agent.call("cad_read")], {
      concurrency: "unbounded",
    });
    expect(answers.filter(({ preview }) => preview)).toHaveLength(1);
    yield* agent.show(null);
    expect((yield* agent.call("cad_check")).preview).toBeUndefined();
  }),
);

live("only a newly found problem is reported, by name, for this revision", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const models = { localModelId: "local", onshapeModelId: "exact" };
    agent.judge({ _tag: "agrees", draftRevision: 1, models });
    expect((yield* agent.call("cad_check")).preview).toBeUndefined();
    const different = {
      _tag: "different",
      partId: "plate",
      name: "Base plate",
      off: 0.004,
    } as const;
    agent.judge({ _tag: "disagrees", draftRevision: 1, models, causes: [different] });
    expect((yield* agent.call("cad_check")).preview?.join(" ")).toMatch(/Base plate.*4 mm/);
    agent.judge({
      _tag: "disagrees",
      draftRevision: 1,
      models,
      causes: [different, { _tag: "missing", partId: "cap", name: "Cap" }],
    });
    const next = (yield* agent.call("cad_read")).preview?.join(" ");
    expect(next).toContain("Cap");
    expect(next).not.toContain("Base plate");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("a refusal arriving during the save is reported once against the replaced revision", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    agent.afterSave(agent.show(refusedPreview));
    const edited = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(edited.preview?.join(" ")).toMatch(/revision 1 before this edit.*Radius too large/);
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("the previous preview refusal survives a new check during cad_edit", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.show(refusedPreview);
    agent.afterSave(agent.show({ ...refusedPreview, draftRevision: 2 }));
    const edited = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(edited.preview?.join(" ")).toMatch(/revision 1 before this edit.*revision 2/);
  }),
);

live("cad_check uses the current local result while the preview and its verdict are pending", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.build;
    yield* agent.show({ _tag: "building", draftRevision: 1 });
    const first = yield* agent.call("cad_check");
    expect(first.rebuilt[0]).toContain("whole draft");
    expect(first.preview).toBeUndefined();
    const ready = {
      _tag: "ready",
      draftRevision: 1,
      batchId: CadBatchId.make("preview"),
      featureIds: {},
      modelId: "preview",
    } as const;
    yield* agent.show({ ...ready, checking: true });
    expect((yield* agent.call("cad_check")).preview).toBeUndefined();
    yield* agent.show(ready);
    expect((yield* agent.call("cad_check")).preview).toBeUndefined();
    yield* agent.show(refusedPreview);
    expect((yield* agent.call("cad_check")).preview?.join(" ")).toContain("Radius too large");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("cad_check skips slow metadata and never starts a build for a cold draft", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    agent.holdStart(Effect.die("cad_check started a rebuild"));
    const slow = yield* holdNext(agent.stands);
    const check = yield* Effect.forkChild(agent.call("cad_check"));
    yield* slow.isAsked;
    yield* TestClock.adjust("200 millis");
    const answer = yield* Fiber.join(check);
    expect(answer.rebuilt).toEqual(["No local result for this revision yet."]);
    expect(answer.parts).toEqual([]);
    expect(answer.notChecked?.[0]).toContain("assembly");
  }),
);

live("a failed local build reports a saved edit without promising another picture", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    agent.fillDisk();
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(saved.revision).toBe(2);
    expect(saved.rebuilt.join(" ")).toMatch(/Saved.*could not draw/);
    expect(saved.rebuilt.join(" ")).not.toContain("follows");
  }),
);

// A solved point can cross either axis. A late drawing must reach only one caller,
// without losing a simultaneous refusal or attributing an old sketch to a new edit.
const movedPoints = (result: CadLocalResult): CadLocalResult => ({
  ...result,
  partly: {
    modelId: result.partly?.modelId ?? result.modelId ?? "partial",
    features: [],
    made: [],
    doubtful: [],
    leftOut: [],
    sketchMoves: [
      ...["pin", "hole"].map((entityId) => ({
        featureId: OnshapeFeatureId.make("row"),
        entityId,
        drawn: [-0.0941, 0.02] as const,
        solved: [0.0941, 0.02] as const,
      })),
      {
        featureId: OnshapeFeatureId.make("edge"),
        entityId: "slot",
        drawn: [0, 0.02],
        solved: [0, -0.02],
      },
      {
        featureId: OnshapeFeatureId.make("offset"),
        entityId: "boss",
        drawn: [0.05, 0],
        solved: [0.03, 0],
      },
    ],
  },
});

// The same warning can arrive with the edit or alongside a late comparison.
const movedWithSize =
  (draft: CadDraft, featureCount = 0) =>
  (result: CadLocalResult): CadLocalResult => ({
    ...movedPoints(result),
    coverage: {
      source: draft.manifest!.source,
      features: Array.from({ length: featureCount }, (_, index) => ({
        featureId: OnshapeFeatureId.make("F" + index),
        drawn: true,
      })),
      sizes: [
        {
          elementId: OnshapeElementId.make(SIZES),
          name: "width",
          drawn: false,
          uncertainParts: ["Clip 2", "Clip 1"],
        },
      ],
    },
  });

live("cad_edit names moved sketch points once alongside a new refusal", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.build;
    // There is no comparison here. Both tools need the size warning
    // before 60 feature statuses fill their replies.
    agent.picture(movedWithSize(agent.drafts.get(mine)!, 60));
    agent.afterSave(agent.show({ ...refusedPreview, draftRevision: 2 }));
    const answer = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(answer.rebuilt.at(-1)).toMatch(/more not shown/);
    expect(answer.rebuilt.join(" ").match(/#width may not show/g)).toHaveLength(1);
    const text = answer.preview?.join(" ");
    expect(text).toMatch(/row.*pin.*hole.*x -94\.1 to \+94\.1 mm/);
    expect(text).toMatch(/left.*first.*origin second/);
    expect(text).toMatch(/edge.*slot.*y \+20 to -20 mm/);
    expect(text).toMatch(/above.*origin first/);
    expect(text).toMatch(/offset.*boss.*x \+50 to \+30 mm/);
    expect(text).not.toContain("right");
    expect(text).toMatch(/depend.*not drawn/);
    expect(text).toContain("Radius too large");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
    const snapshot = yield* agent.call("cad_check");
    expect(snapshot.rebuilt.at(-1)).toMatch(/more not shown/);
    expect(snapshot.rebuilt.join(" ").match(/#width may not show/g)).toHaveLength(1);
  }),
);

live("a late sketch warning reaches only one concurrent CAD call and skips stale drawings", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.build;
    const source = agent.drafts.get(mine)!.manifest!.source;
    agent.picture((result) => ({
      ...movedPoints(result),
      coverage: {
        source: { ...source, elementId: OnshapeElementId.make("7".repeat(24)) },
        features: [],
        sizes: [],
      },
    }));
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
    agent.picture((result) => ({ ...movedPoints(result), draftRevision: 0 }));
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
    agent.picture(movedPoints);
    const answers = yield* Effect.all([agent.call("cad_read"), agent.call("cad_check")], {
      concurrency: "unbounded",
    });
    expect(answers.filter(({ preview }) => preview?.join(" ").includes("pin"))).toHaveLength(1);
  }),
);

live("the next edit reports late sketch moves against the revision it replaced", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.build;
    agent.picture((result) => (result.draftRevision === 1 ? movedPoints(result) : result));
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(saved.preview?.join(" ")).toMatch(/revision 1 before this edit.*pin/);
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("a slow build outlives the edit, and a check never measures the previous drawing", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.build;
    yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [update("missing", quantity("lengthValue", "96 mm"))],
    });
    expect(agent.scheduled).toEqual([]);
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    agent.holdStart(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    );
    const edit = yield* Effect.forkChild(
      agent.call("cad_edit", {
        revision: 1,
        edits: [update(ids.width, quantity("lengthValue", "96 mm"))],
      }),
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("8 seconds");
    const saved = yield* Fiber.join(edit);
    expect(saved.revision).toBe(2);
    expect(agent.scheduled).toEqual([saved.revision]);
    expect(saved.rebuilt[0]).toContain("Saved");
    expect(saved.rebuilt.join(" ")).not.toMatch(/cad_check|Onshape/);
    const before = yield* agent.call("cad_check");
    expect(before.parts).toEqual([]);
    expect(before.revision).toBe(2);
    expect(agent.scheduled).toEqual([saved.revision]);
    yield* Deferred.succeed(gate, undefined);
    expect(yield* agent.finished).toBe(saved.revision);
    // The viewer can get a body preview while the worker still has this revision.
    agent.picture(
      (result) => ({
        ...result,
        partly: {
          modelId: result.modelId!,
          bodyPreview: true,
          features: [],
          made: [],
          doubtful: [],
          leftOut: [],
        },
      }),
      true,
    );
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
    agent.picture(movedWithSize(agent.drafts.get(mine)!));
    const after = yield* agent.call("cad_check");
    expect.soft(after.rebuilt).toContain("#width may not show on every part yet: Clip 2, Clip 1.");
    expect.soft(after.preview?.join(" ")).not.toContain("#width may not show");
    expect(after.parts.join(" ")).toContain("96 x");
    expect(after.preview?.join(" ")).toContain("pin");
    expect(after.preview?.join(" ")).toContain("Draft revision 2: Changed:");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

// When edits overlap, a rebuild can finish during the second save. Dropping it
// loses both the late answer and the baseline for the second comparison.
live("the previous drawing finishes during the next edit", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.build;
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    agent.holdStart(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    );
    const edit = yield* Effect.forkChild(
      agent.call("cad_edit", {
        revision: 1,
        edits: [update(ids.thickness, quantity("lengthValue", "14 mm"))],
      }),
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("8 seconds");
    const saved = yield* Fiber.join(edit);
    expect(saved.preview).toBeUndefined();
    agent.afterSave(
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, undefined);
        expect(yield* agent.finished).toBe(saved.revision);
      }),
    );
    const next = yield* agent.call("cad_edit", {
      revision: saved.revision,
      edits: [{ action: "update", featureId: ids.bore, changes: { name: "Renamed bore" } }],
    });
    expect(next.preview?.join(" ")).toContain("Draft revision 2: Changed:");
    expect(next.rebuilt).toContain("Nothing changed in the drawing.");
    expect((yield* agent.call("cad_read")).preview).toBeUndefined();
  }),
);

live("names and colors a part, says which there are, and which name goes to none", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const asked = agent.copies.calls.length;
    yield* agent.build;
    const [part = ""] = (yield* agent.call("cad_check")).parts;
    const [, madeBy = ""] = /; part 1 of feature ([^\s;]+)/.exec(part) ?? [];
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        { action: "set_part", featureId: madeBy, name: "Tower bracket" },
        { action: "set_part", featureId: madeBy, color: "#6B7075" },
      ],
    });
    expect(saved.changes[0]).toMatch(/^Part 1 of ".+" \(\S+\): "Tower bracket", #6b7075$/);
    const { parts, problems } = yield* agent.call("cad_check");
    expect(problems).toEqual([]);
    expect(unsized(parts)).toEqual([`"Tower bracket"; part 1 of feature ${madeBy}; #6b7075`]);
    const { mirror } = agent.copies;
    const { partLooks, historySince } = yield* mirror.readDraft({ threadId: mine });
    expect(partLooks?.[0]).toEqual({
      madeBy,
      nth: 0,
      name: "Tower bracket",
      color: [107, 112, 117],
      given: { count: 1, min: expect.any(Array), max: expect.any(Array) },
    });
    // Undo is a step back to the version before, which has none.
    const before = yield* mirror.readDraftVersion({ threadId: mine, revision: historySince });
    expect(before.partLooks).toBeUndefined();
    yield* mirror.updateDraft(
      { threadId: mine, revision: saved.revision, operations: [], partLooks: [] },
      "user",
    );
    expect((yield* mirror.readDraft({ threadId: mine })).partLooks).toBeUndefined();
    expect((yield* mirror.readHistory({ threadId: mine }))[0]).toMatchObject({
      redoTo: saved.revision,
    });
    for (const [edit, why] of [
      [{ featureId: "nothing", name: "A" }, "no feature nothing"],
      [{ featureId: madeBy }, "needs a name, a color or both"],
      [{ featureId: ids.bore, name: "A hole" }, "No part is surely number 1"],
      [{ featureId: madeBy, number: 2, name: "A second" }, "No part is surely number 2"],
    ] as const)
      expect(
        yield* agent.refusal("cad_edit", {
          revision: saved.revision + 1,
          edits: [{ action: "set_part", ...edit }],
        }),
      ).toContain(why);
    expect(agent.copies.calls).toHaveLength(asked);
  }),
);

// N18: nobody could find the part again after the next edit.
live("names a part once it is drawn, and it keeps the name through a new size", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { mirror } = agent.copies;
    yield* mirror.startPart({ threadId: mine }, "user");
    const { revision } = yield* agent.call("cad_read");
    const isBase = ({ name }: { readonly name: string }) => name === "Base";
    const drawn = bracket.features.slice(0, bracket.features.findIndex(isBase) + 1);
    const { featureId } = drawn.at(-1)!;
    const add = drawn.map((feature) => ({ action: "add", feature }));
    const name = { action: "set_part", featureId, name: "Side plate" };
    const looksNow = Effect.map(mirror.readDraft({ threadId: mine }), (draft) => draft.partLooks);

    const first = yield* agent.call("cad_edit", { revision, edits: add });
    const part = `part 1 of feature ${featureId}`;
    expect((yield* agent.call("cad_check")).parts).toEqual([expect.stringContaining(part)]);
    const named = yield* agent.call("cad_edit", { revision: first.revision, edits: [name] });
    const before = (yield* looksNow)?.[0]?.given;
    const thicker = update(ids.thickness, quantity("lengthValue", "14 mm"));
    yield* agent.call("cad_edit", { revision: named.revision, edits: [thicker] });
    const { parts } = yield* agent.call("cad_check");
    expect(parts).toEqual([expect.stringContaining(`"Side plate"; ${part}`)]);
    // Named again, it is the new size that is noted.
    const { revision: now } = yield* agent.call("cad_read");
    yield* agent.call("cad_edit", { revision: now, edits: [name] });
    expect((yield* looksNow)?.[0]?.given).not.toEqual(before);

    const { revision: last } = yield* agent.call("cad_read");
    // So thin, it is not surely the same part, and the agent hears that its name goes to none.
    const thin = update(ids.thickness, quantity("lengthValue", "2 mm"));
    yield* agent.call("cad_edit", { revision: last, edits: [thin] });
    expect((yield* agent.call("cad_check")).parts).toEqual([
      expect.stringMatching(/^NO PART is surely number 1 .*"Side plate" goes to none/),
      expect.stringContaining(part),
    ]);
  }),
);

// Drawing a part and naming it in one call. Ways to fail: the shape is refused or drawn twice because of the
// name, a wrong body gets it, the agent is told of a name that is not there, or undo needs two steps.

/** An empty part, and what an agent does to it. */
const emptyPart = Effect.fn("emptyPart")(function* () {
  const agent = yield* connect(bracket.features);
  const { mirror } = agent.copies;
  yield* mirror.startPart({ threadId: mine }, "user");
  const { revision } = yield* agent.call("cad_read");
  const now = mirror.readDraft({ threadId: mine });
  return { ...agent, mirror, revision, now };
});
/** The lines about parts without the size at their end, which has a test of its own. */
const unsized = (parts: ReadonlyArray<string> = []) =>
  parts.map((line) => line.replace(/; [^;]* mm along X, Y, Z, from [^;]*$/, ""));
const adding = (...features: ReadonlyArray<object>) =>
  features.map((feature) => ({ action: "add", feature }));
const naming = (featureId: string, name: string, more: object = {}) => ({
  action: "set_part",
  featureId,
  name,
  ...more,
});

const partChanges = (...pair: Parameters<typeof partChangeLines>) => {
  const { summary, notes } = partChangeLines(...pair);
  return [summary, ...notes].filter(Boolean).join(" ");
};

// A mirror gives every copy a new id. Count replacements once, keep additions
// and removals separate, and consume repeated names only as often as they occur.
it("counts mirrored replacements against the current drawing", () => {
  const array = Array.from({ length: 72 }, (_, i) => ({
    partId: String(i),
    name: `Plate ${i}`,
    shape: `left ${i}`,
  }));
  const copies = array.map(({ name }, i) => ({ partId: `copy${i}`, name, shape: `right ${i}` }));
  const fixed = Array.from({ length: 10 }, (_, i) => ({
    partId: `base${i}`,
    name: "Belt",
    shape: `base ${i}`,
  }));
  const before = [...array, ...fixed];
  const list = "Plate 0, Plate 1, Plate 2, Plate 3, Plate 4, Plate 5 and 66 more";
  expect
    .soft(partChanges({ parts: before }, { parts: [...copies, ...fixed] }))
    .toBe(`Changed: ${list} (72 of 82 parts). The other 10 look as before.`);
  expect
    .soft(partChanges({ parts: before }, { parts: [...before, ...copies] }))
    .toBe(`Added: ${list} (72 of 154 parts). The other 82 look as before.`);
  const fewer = before.slice(0, -1);
  expect
    .soft(partChanges({ parts: before }, { parts: fewer }))
    .toBe("Removed: Belt (81 parts now). All 81 look as before.");
  expect
    .soft(
      partChanges(
        { parts: before },
        { parts: [{ ...array[0]!, shape: "longer" }, ...fewer.slice(1)] },
      ),
    )
    .toBe("Changed: Plate 0 (1 of 81 parts). Removed: Belt. The other 80 look as before.");
  const replacements = copies.slice(0, 2).map((part) => ({ ...part, name: "Belt" }));
  expect
    .soft(partChanges({ parts: fixed.slice(0, 3) }, { parts: replacements }))
    .toBe("Changed: Belt, Belt (2 of 2 parts). Removed: Belt.");
  expect
    .soft(partChanges({ parts: replacements }, { parts: fixed.slice(0, 3) }))
    .toBe("Changed: Belt, Belt (2 of 3 parts). Added: Belt.");
});

// A doubtful id may be absent, retained, or rebuilt without a cut. Coverage
// can be the only record of an omitted body after a trailing operation.
it("keeps withheld plates separate from removals in both directions", () => {
  const lid = { partId: "lid", name: "Lid", shape: "flat" };
  const rail = { partId: "rail", name: "Rail", shape: "long" };
  const full = { parts: [lid, rail] };
  // A rebuilt part can match its old mesh even when the worker cannot
  // verify its origin. It would be wrong to say the rebuild failed.
  const motor = partChanges(full, {
    parts: [lid, { ...rail, shape: "longer" }],
    made: [lid],
    doubtful: [lid],
    sizes: [
      {
        elementId: OnshapeElementId.make(SIZES),
        name: "pinGap",
        drawn: false,
        uncertainParts: ["Lid"],
      },
    ],
    incomplete: true,
  });
  expect(motor).toBe(
    "Changed: Rail (1 of 2 parts). The other part looks as before. #pinGap may not show on every part yet: Lid.",
  );
  const twin = { ...lid, partId: "twin" };
  const gap = (name: string) => [
    { name: "depth", elementId: OnshapeElementId.make(SIZES), drawn: false, missingParts: [name] },
  ];
  for (const doubtful of [[twin], []]) {
    const twins = { parts: [lid, twin] };
    const partial = { parts: [lid], doubtful, sizes: gap("Lid"), incomplete: true };
    expect(partChanges(twins, partial)).toBe(
      "#depth is missing only on omitted parts. Left out of this picture, not deleted: Lid.",
    );
    expect(partChanges(partial, twins)).toBe("Not drawn previously: Lid.");
  }
  for (const partial of [
    { parts: [rail], doubtful: [lid], incomplete: true },
    { parts: [rail], sizes: gap("Lid"), incomplete: true },
  ]) {
    expect(partChanges(full, partial)).toMatch(
      /^(#depth is missing only on omitted parts\. )?Left out of this picture, not deleted: Lid\.$/,
    );
    expect(partChanges(partial, full)).toBe("Not drawn previously: Lid.");
  }
  expect(
    partChanges(full, {
      parts: [lid],
      doubtful: [lid],
      sizes: gap("Lid"),
      incomplete: true,
    }),
  ).toBe(
    "Removed: Rail (1 part now). One part looks as before. It couldn’t be recalculated here. #depth isn't shown on: Lid.",
  );
  expect(
    partChanges(full, {
      parts: [{ ...lid, partId: "local", shape: "wide" }, rail],
      made: [{ partId: "local", name: "Lid", syncedPartId: "lid" }],
      doubtful: [{ partId: "local", name: "Lid" }],
      sizes: gap("Lid (missing Bore)"),
      incomplete: true,
    }),
  ).toBe(
    "Changed: Lid (1 of 2 parts). The other part looks as before. #depth isn't shown on: Lid (missing Bore).",
  );
});

// A late drawing can omit more than six bodies and retain a stale floor.
// Neither a repeated size nor a missing cut should add another omission.
live("cad_read groups omitted bodies once and identifies the stale size on a retained floor", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    yield* agent.build;
    const source = agent.drafts.get(mine)!.manifest!.source;
    const posts = Array.from({ length: 8 }, (_, i) => "Post " + (i + 1));
    const gate = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    agent.holdStart(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    );
    const edit = yield* Effect.forkChild(
      agent.call("cad_edit", {
        revision: 1,
        edits: [update(ids.boss, quantity("depth", "15 mm"))],
      }),
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust(2000);
    const saved = yield* Fiber.join(edit);
    yield* Deferred.succeed(gate, undefined);
    expect(yield* agent.finished).toBe(saved.revision);
    const floor = agent.drawnParts()[0]!.name;
    const size = { elementId: source.elementId, drawn: false };
    agent.picture((result) => ({
      ...result,
      coverage: {
        source,
        features: [],
        sizes: [
          { ...size, name: "plate", missingParts: [...posts, floor] },
          { ...size, name: "wall", missingParts: posts, uncertainParts: ["Belt"] },
          { ...size, name: "pinGap", uncertainParts: ["Clip 1", "Clip 2"] },
          { ...size, name: "width", missingParts: [] },
        ],
      },
    }));
    const reply = (yield* agent.call("cad_read")).preview?.join(" ");
    expect.soft(reply).toContain(`#plate isn't shown on: ${floor}.`);
    expect.soft(reply).toContain("Left out of this picture, not deleted: Post 1–8.");
    expect.soft(reply).toContain("Not in this picture: #width.");
    expect
      .soft(reply)
      .toContain(
        "#wall is missing only on omitted parts. #wall may not show on every part yet: Belt.",
      );
    expect.soft(reply).toContain("#pinGap may not show on every part yet: Clip 1–2.");
    expect(reply).not.toMatch(/Left out[^.]*Belt|Left out[^.]*Clip/);
    expect(reply).not.toMatch(/Post 1.*Post 1|Removed:/);
  }),
);

live("cad_edit names new and gone parts, and never counts doubtful parts as unchanged", () =>
  Effect.gen(function* () {
    const agent = yield* emptyPart();
    const first = yield* agent.call("cad_edit", {
      revision: agent.revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    const second = yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: adding(...blocks("lid", "Lid", [0.2])),
    });
    expect(second.rebuilt).toContain("Added: Lid (1 of 2 parts). The other part looks as before.");
    const rail = agent.drawnParts().find(({ name }) => name === "Rail")!;
    agent.picture((result) =>
      result.draftRevision === second.revision
        ? result
        : {
            ...result,
            modelId: null,
            stop: { reason: "not-supported", featureId: null, message: "Incomplete" },
            partly: {
              modelId: result.modelId!,
              made: [],
              features: [],
              leftOut: [],
              doubtful: [{ partId: rail.partId, name: rail.name }],
            },
          },
    );
    const third = yield* agent.call("cad_edit", {
      revision: second.revision,
      edits: [{ action: "delete", featureId: "lid" }],
    });
    expect(third.rebuilt).toContain(
      "Removed: Lid (1 part now). One part looks as before. It couldn’t be recalculated here.",
    );
    expect(third.rebuilt.join(" ")).not.toMatch(/the same|Nothing changed/);
    expect(third.rebuilt.join(" ")).toContain("Parts shown may still have their old size");
  }),
);

// One import, repeated names and a restored solid without a maker. The pick must
// survive the real rebuild, and a bad second request must cancel the whole batch.
const importedShape = Effect.fn("importedShape")(function* (overlap = false, lastX = 0.3) {
  const seed = yield* importParts(new Map([[mine, blocks("seed", "Seed", [0, 0.1, 0.2, lastX])]]));
  const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
  const ids = ["KTxB", "other", "third", "restored:copy"];
  const names = ["Module", "Module", "Side plate", "Motor mount"];
  return withPartDetails(
    yield* (yield* FileSystem.FileSystem).readFile(file!),
    (part, header) => {
      const i = header.parts.indexOf(part);
      return {
        ...part,
        partId: ids[i]!,
        name: names[i]!,
        transform: overlap ? header.parts[0]!.transform : part.transform,
        faceFeatureIds: part.faceIds.map(() =>
          i === 3 ? [] : [OnshapeFeatureId.make("imported")],
        ),
      };
    },
    { solids: ids, createdBy: { imported: ids.slice(0, 3) } },
  );
});

const importedParts = Effect.fn("importedParts")(function* (
  overlap = false,
  tables: Parameters<typeof importParts>[1] = [],
  maker: object = {
    featureId: "imported",
    featureType: "importDerived",
    name: "Fixed parts",
    parameters: [],
  },
) {
  const shape = yield* importedShape(overlap);
  const agent = yield* connect([maker], tables, undefined, shape);
  return { ...agent, shape };
});

// Removing the last mirror and its cleanup restores one body. The three
// excluded import bodies keep their ids. A name on the copy changes owners.
const mirroredImport = Effect.fn("mirroredImport")(function* () {
  // The restored block at x=260..320 mm touches the side plate at x=200..260.
  // "third" has no maker in the feature list. "other" also has an earlier
  // maker that the mirror did not exclude, so its original pick must fail.
  const fixed = ["KTxB", "other"];
  const file = withPartDetails(
    yield* importedShape(false, -0.32),
    (p) =>
      p.partId !== "restored:copy"
        ? p
        : {
            ...p,
            partId: "copy",
            faceFeatureIds: p.faceIds.map(() => [OnshapeFeatureId.make("mirror")]),
          },
    {
      solids: [...fixed, "third", "copy"],
      createdBy: {
        imported: fixed,
        outside: ["third"],
        split: ["other"],
        mirror: ["copy"],
        cleanup: [],
      },
    },
  );
  const source =
    'qSubtraction(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), qUnion([qCreatedBy(makeId("imported"), EntityType.BODY), qCreatedBy(makeId("outside"), EntityType.BODY)]))';
  const entities = (text: string) => ({
    ...query("entities", text),
    queries: [
      {
        btType: "BTMIndividualQuery-138",
        queryString: `query=${text};`,
        deterministicIds: ["original"],
      },
    ],
  });
  const features = [
    unbuilt("split"),
    { featureId: "imported", featureType: "importDerived", name: "Frame", parameters: [] },
    {
      btType: "BTMFeature-134",
      featureType: "mirror",
      featureId: "mirror",
      name: "Mirror",
      parameters: [
        { ...choice("patternType", "PART"), enumName: "MirrorType" },
        { ...choice("operationType", "NEW"), enumName: "NewBodyOperationType" },
        entities(source),
        query("mirrorPlane", 'query=qCreatedBy(makeId("Right"), EntityType.FACE);'),
      ],
    },
    {
      btType: "BTMFeature-134",
      featureType: "deleteBodies",
      featureId: "cleanup",
      name: "Cleanup",
      parameters: [
        entities(`qSubtraction(${source}, qCreatedBy(makeId("mirror"), EntityType.BODY))`),
      ],
    },
  ];
  return { features, file };
});

// The plate moves with the size. A skipped feature also sees that size
// and might remove one module. A warning about the restored motor cannot
// establish that both imported modules are still available for the pick.
for (const [input, outcome] of [
  ["#span", "a changed skipped input refuses the pick"],
  ["6 mm", "a fixed skipped input warns about later sizes"],
  [null, "no readable custom inputs accepts the pick with a warning"],
] as const)
  live("direct deletion after unmirroring with " + outcome, () =>
    Effect.gen(function* () {
      const { features } = yield* mirroredImport();
      const plate = blocks("outside", "Side plate", [0.2]).map((f) => ({
        ...f,
        parameters: f.parameters.map((p) =>
          "parameterId" in p && p.parameterId === "depth"
            ? { ...p, expression: "#span + #thk" }
            : p,
        ),
      }));
      const custom = {
        ...unbuilt("cut"),
        parameters: input ? [quantity("offset", input)] : [],
      };
      const lugs = blocks("imported", "Modules", [0, 0.1]);
      const seed = yield* importParts(
        new Map([[mine, [...lugs, ...plate, ...blocks("copy", "Motor mount", [-0.38])]]]),
        [sizes],
      );
      const path = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
      const ids = ["KTxB", "other", "third", "copy"];
      const shape = withPartDetails(
        yield* (yield* FileSystem.FileSystem).readFile(path!),
        (p, h) => {
          const partId = ids[h.parts.indexOf(p)]!;
          return {
            ...p,
            partId,
            ...(partId === "copy" && {
              faceFeatureIds: p.faceIds.map(() => [OnshapeFeatureId.make("mirror")]),
            }),
          };
        },
        {
          solids: ids,
          createdBy: {
            imported: ids.slice(0, 2),
            outside: ["third"],
            mirror: ["copy"],
            cleanup: [],
          },
        },
      );
      const agent = yield* connect(
        [...lugs, custom, ...plate, ...features.slice(-2)],
        [sizes],
        undefined,
        shape,
      );
      yield* agent.call("cad_edit", {
        revision: 1,
        edits: ["cleanup", "mirror"].map((featureId) => ({ action: "delete", featureId })),
      });
      let picture: CadLocalResult | undefined;
      agent.picture((r) => {
        if (r.draftRevision === 3) picture = r;
        return r;
      });
      yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("9 mm")] });
      yield* agent.build;
      yield* agent.call("cad_check");
      expect(picture?.coverage?.sizes[0]?.uncertainParts).toEqual(["Motor mount"]);
      expect(picture?.partly?.made).toMatchObject([{ syncedPartId: "third" }]);
      const pick = { revision: 3, edits: [{ action: "deletePart", part: "KTxB" }] };
      if (input === "#span") {
        const refusal = yield* agent.refusal("cad_edit", pick);
        expect(refusal).toMatch(sendFirst);
        expect(refusal).not.toMatch(/restore|reapply/i);
        expect(agent.drafts.get(mine)!.revision).toBe(3);
        // Returning to the previous edit still leaves a changed input to the skipped cut.
        yield* agent.call("cad_edit", { revision: 3, edits: [setSpan("12 mm")] });
        yield* agent.build;
        expect(yield* agent.refusal("cad_edit", { ...pick, revision: 4 })).toMatch(sendFirst);
        yield* agent.call("cad_edit", { revision: 4, edits: [setSpan("9 mm")] });
        yield* agent.build;
        expect(yield* agent.refusal("cad_edit", { ...pick, revision: 5 })).toMatch(sendFirst);
        yield* agent.call("cad_edit", { revision: 5, edits: [setSpan("80 mm")] });
        yield* agent.call("cad_edit", { ...pick, revision: 6 });
        const change = [setSpan("9 mm"), setSpan("5 mm", { name: "thk" })];
        yield* agent.call("cad_edit", { revision: 7, edits: change });
        yield* agent.build;
        const before = agent.drafts.get(mine)!;
        const reason = yield* agent.refusal("cad_edit", {
          revision: 8,
          edits: [{ action: "deletePart", part: "other" }],
        });
        expect(reason).toBe(refusal);
        expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toMatch(
          /applied here, but couldn't be checked/i,
        );
        yield* agent.call("cad_edit", {
          revision: 8,
          edits: [setSpan("80 mm"), setSpan("3 mm", { name: "thk" })],
        });
        yield* agent.build;
        expect(agent.drafts.get(mine)!.variableChanges).toHaveLength(0);
        yield* agent.call("cad_edit", {
          revision: 9,
          edits: [{ action: "deletePart", part: "other" }],
        });
        const second = agent.drafts.get(mine)!.workingFeatures.at(-1);
        expect(JSON.stringify(second)).toMatch(/qClosestTo.*qCreatedBy.*imported/);
        yield* agent.call("cad_edit", { revision: 10, edits: change });
        yield* agent.build;
        agent.picture((r) => (picture = r));
        yield* agent.call("cad_check");
        expect(picture?.coverage?.features.filter((f) => f.drawn && f.unchecked)).toHaveLength(2);
        expect(agent.drafts.get(mine)!.variableChanges).toEqual(before.variableChanges);
        expect(agent.drawnParts()).toHaveLength(2);
      } else {
        const saved = yield* agent.call("cad_edit", pick);
        expect(saved.revision).toBe(4);
        expect(saved.warning).toContain("with the mirror removed");
        expect(saved.warning).toContain("a later one, can change which part is deleted");
        if (input === null) {
          yield* agent.call("cad_edit", { revision: 4, edits: [setSpan("12 mm")] });
          yield* agent.build;
          const next = yield* agent.call("cad_edit", {
            revision: 5,
            edits: [{ action: "deletePart", part: "other" }],
          });
          expect(next.warning).toContain("with the mirror removed");
          yield* agent.build;
          expect(agent.drawnParts()).toHaveLength(2);
        }
      }
    }),
  );

for (const replay of [false, true])
  live(
    "direct deletion after a size and mirror removal checks the entire original pick group " +
      (replay ? "with a plane" : "without a plane"),
    () =>
      Effect.gen(function* () {
        const { features, file } = yield* mirroredImport();
        const agent = yield* connect(features, [sizes], undefined, file);
        yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("90 mm")] });
        yield* agent.call("cad_edit", {
          revision: 2,
          edits: [
            ...["cleanup", "mirror"].map((featureId) => ({ action: "delete", featureId })),
            ...(replay ? [{ ...addGuide, afterFeatureId: "imported" }] : []),
          ],
        });
        yield* agent.build;
        const draft = agent.drafts.get(mine)!;
        const modelId = "8".repeat(64);
        const restored = inverseBodies(draft, file)!;
        // The comparison needs a rebuilt part. Replace the unrelated side
        // plate, keeping both modules and the uncertain restored motor.
        const from = readShapeFile(restored.file);
        const made = { partId: "local:outside:0", syncedPartId: "third", name: "Side plate" };
        const parts = from.header.parts.map((part) =>
          part.partId === made.syncedPartId ? { ...part, partId: made.partId } : part,
        );
        const resized = joinParts(parts.map((part) => ({ from, part })))!;
        yield* agent.savePicture(modelId, resized);
        const pick = (part: string) => ({ revision: 3, edits: [{ action: "deletePart", part }] });
        const show = (
          doubtful: { partId: string; name: string }[],
          drawn = true,
          verified = true,
        ) =>
          agent.picture((r) =>
            r.draftRevision !== 3
              ? r
              : {
                  ...r,
                  modelId: null,
                  partly: {
                    modelId,
                    missesParts: true,
                    ...(verified && { level: "probable" as const }),
                    made: [made],
                    features: [],
                    leftOut: [],
                    doubtful,
                  },
                  coverage: {
                    source: draft.manifest!.source,
                    features: features.slice(-2).map((f) => ({
                      featureId: OnshapeFeatureId.make(f.featureId),
                      name: f.name,
                      drawn,
                    })),
                    sizes: draft.variableChanges.map(({ elementId, name }) => ({
                      elementId,
                      name,
                      drawn: false,
                      uncertainParts: ["Motor mount"],
                    })),
                  },
                },
          );
        expect(yield* agent.refusal("cad_edit", { ...pick("KTxB"), revision: 2 })).toMatch(
          /draft changed/i,
        );
        if (!replay) {
          for (const verified of [true, false]) {
            show([], false, verified);
            const incomplete = yield* agent.refusal("cad_edit", pick("KTxB"));
            expect(incomplete).toMatch(/complete drawing/i);
            expect(incomplete).not.toMatch(/restore|apply.*again/i);
          }
          show([], true, false);
          expect(yield* agent.refusal("cad_edit", pick("KTxB"))).toMatch(/cannot verify/i);
        }
        show([{ partId: "other", name: "Module" }]);
        expect(yield* agent.refusal("cad_edit", pick("KTxB"))).toMatch(/size.*Module/i);
        show([]);
        if (!replay)
          expect(yield* agent.refusal("cad_edit", pick("restored:copy"))).toMatch(
            /size.*Motor mount/i,
          );
        for (const next of [
          parts.filter((p) => p.partId !== "other"),
          [...parts, { ...parts[0]!, partId: "another" }],
        ]) {
          yield* agent.savePicture(modelId, joinParts(next.map((part) => ({ from, part })))!);
          expect(yield* agent.refusal("cad_edit", pick("KTxB"))).toMatch(/cannot verify/i);
        }
        yield* agent.savePicture(modelId, resized);
        expect(agent.drafts.get(mine)).toEqual(draft);
        if (replay) {
          // The edited picture above cannot stand in for the real size-only trial.
          expect(yield* agent.refusal("cad_edit", pick("KTxB"))).toMatch(
            /just the size changes.*send and sync/i,
          );
          expect(agent.drafts.get(mine)).toEqual(draft);
          return;
        }
        const saved = yield* agent.call("cad_edit", pick("KTxB"));
        expect(saved.revision).toBe(4);
        expect(saved.warning).toContain("with the mirror removed");
        expect(JSON.stringify(agent.drafts.get(mine)!.workingFeatures.at(-1))).toContain(
          "imported",
        );
      }),
  );

live(
  "direct deletion after resizing cannot use a half removed mirror or another feature change",
  () =>
    Effect.gen(function* () {
      const { features, file } = yield* mirroredImport();
      const agent = yield* connect(features, [sizes], undefined, file);
      const remove = (featureId: string) => ({ action: "delete", featureId });
      for (const [revision, edits] of [
        [1, [setSpan("90 mm"), remove("cleanup")]],
        [2, [remove("mirror"), remove("split")]],
      ] as const) {
        const saved = yield* agent.call("cad_edit", { revision, edits });
        yield* agent.build;
        expect(
          yield* agent.refusal("cad_edit", {
            revision: saved.revision,
            edits: [{ action: "deletePart", part: "KTxB" }],
          }),
        ).toMatch(/cannot verify.*feature.*delete/i);
      }
    }),
);

live("direct deletion after removing a mirror pair requires the same pick in both drawings", () =>
  Effect.gen(function* () {
    const { features, file } = yield* mirroredImport();
    const agent = yield* connect(features, [sizes], undefined, file);
    const before = agent.drafts.get(mine)!;
    const remove = (featureId: string) => ({ action: "delete", featureId });
    const pick = (part: string) => ({ action: "deletePart", part });
    const pair = [remove("cleanup"), remove("mirror")];
    for (const edits of [
      [...pair, pick("KTxB"), pick("third")],
      [...pair, setSpan("90 mm"), pick("KTxB")],
    ]) {
      expect(yield* agent.refusal("cad_edit", { revision: 1, edits })).toMatch(
        /one part.*unedited synced draft/i,
      );
    }
    expect(
      yield* agent.refusal("cad_edit", { revision: 1, edits: [...pair, pick("other")] }),
    ).toMatch(/cannot confirm the same pick/i);
    expect(
      yield* agent.refusal("cad_edit", { revision: 1, edits: [pick("KTxB"), ...pair] }),
    ).toContain("with the part last");
    for (const edits of [
      [remove("mirror"), pick("KTxB")],
      [remove("imported"), remove("mirror"), pick("KTxB")],
      [...pair, pick("Module")],
      [...pair, pick("copy")],
      [...pair, pick("restored:copy")],
      [...pair, pick("Motor mount")],
    ]) {
      expect(yield* agent.refusal("cad_edit", { revision: 1, edits })).toMatch(
        /nothing was saved/i,
      );
      expect(agent.drafts.get(mine)).toEqual(before);
    }
    const saved = yield* agent.call("cad_edit", { revision: 1, edits: [...pair, pick("KTxB")] });
    expect(saved.revision).toBe(2);
    expect(saved.warning).toMatch(/position/i);
    expect(saved.changes.join(" ")).toMatch(/before removing the mirror.*restored.*Motor mount/i);
    expect(saved.changes.join(" ")).toContain("position after un-mirroring, check cad_view");
    expect(
      yield* agent.refusal("cad_edit", { revision: 1, edits: [...pair, pick("KTxB")] }),
    ).toMatch(/draft changed/i);
    expect(
      yield* agent.refusal("cad_edit", { revision: 2, edits: [...pair, pick("KTxB")] }),
    ).toMatch(/one part.*unedited synced draft/i);
    expect(
      agent
        .drawnParts()
        .map((p) => p.partId)
        .sort(),
    ).toEqual(["other", "restored:copy", "third"]);
    const { mirror } = agent.copies;
    expect((yield* agent.history)[0]?.undoTo).toBe(1);
    const operations = diffFeatures(
      agent.drafts.get(mine)!.workingFeatures,
      before.workingFeatures,
    );
    const undo = yield* mirror.updateDraft({ threadId: mine, revision: 2, operations }, "user");
    expect((yield* mirror.readDraft({ threadId: mine })).workingFeatures).toEqual(
      before.workingFeatures,
    );
    const resized = yield* agent.call("cad_edit", {
      revision: undo.revision,
      edits: [setSpan("90 mm")],
    });
    const edits = [...pair, pick("KTxB")];
    expect(yield* agent.refusal("cad_edit", { revision: resized.revision, edits })).toMatch(
      /unedited synced draft/i,
    );
    const renamed = yield* mirror.updateDraft(
      {
        threadId: mine,
        revision: resized.revision,
        operations: [],
        variableChanges: [],
        partLooks: [
          {
            madeBy: OnshapeFeatureId.make("imported"),
            nth: 0,
            name: "Plate",
            given: { count: 3, min: [0, 0, 0], max: [0.06, 0.04, 0.006] },
          },
        ],
      },
      "user",
    );
    expect(yield* agent.refusal("cad_edit", { revision: renamed.revision, edits })).toMatch(
      /unedited synced draft/i,
    );
    const clean = yield* mirror.updateDraft(
      { threadId: mine, revision: renamed.revision, operations: [], partLooks: [] },
      "user",
    );
    yield* agent.call("cad_edit", {
      revision: clean.revision,
      edits: [...pair.toReversed(), pick("Side plate")],
    });
    expect(JSON.stringify(agent.drafts.get(mine)!.workingFeatures.at(-1)!.parameters)).toContain(
      "qEverything",
    );
    expect(
      agent
        .drawnParts()
        .map((p) => p.partId)
        .sort(),
    ).toEqual(["KTxB", "other", "restored:copy"]);
  }),
);

// A saved deletion can be visible without being a safe starting point for the next pick.
live("names an unchecked deletion and refuses a new pick from it", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts();
    const first = yield* agent.call("cad_edit", { revision: 1, steps: "delete third" });
    yield* agent.build;
    const reason = "“Remove module” is applied here, but couldn't be checked.";
    const draft = agent.drafts.get(mine)!;
    const coverage = {
      source: draft.manifest!.source,
      features: [
        {
          featureId: OnshapeFeatureId.make("deletePart1"),
          name: "Remove module",
          drawn: true,
          unchecked: true as const,
          reason,
        },
      ],
      sizes: [],
    };
    let shown: CadLocalResult | undefined;
    agent.picture((result) => (shown = { ...result, coverage }));
    expect.soft((yield* agent.call("cad_check")).rebuilt).toContain(reason);
    expect.soft(shapeFrom(draft, shown!, shown!.partly!.modelId).doubts).toContain(reason);
    expect(
      yield* agent.refusal("cad_edit", { revision: first.revision, steps: "delete KTxB" }),
    ).toMatch(/nothing was saved/i);
  }),
);

const patterned = Effect.fn("patterned")(function* (
  gap: boolean,
  spacing = 100,
  stacked: 0 | 2 | 3 = 0,
) {
  const tables = [
    { ...sizes, variables: [{ ...size("count", "2"), type: "NUMBER", value: "2.0" }] },
  ];
  const pattern = {
    btType: "BTMFeature-134",
    featureId: "row",
    featureType: "linearPattern",
    name: "Row",
    parameters: [
      { ...choice("patternType", "PART"), enumName: "PatternType" },
      { ...choice("operationType", "NEW"), enumName: "NewBodyOperationType" },
      query("entities", 'query=qCreatedBy(makeId("seed"), EntityType.BODY);'),
      query(
        "directionOne",
        `query=qCreatedBy(makeId("${stacked ? "Top" : "Right"}"), EntityType.FACE);`,
      ),
      quantity("distance", Math.abs(spacing) + " mm"),
      { btType: "BTMParameterBoolean-144", parameterId: "oppositeDirection", value: spacing < 0 },
      { ...quantity("instanceCount", stacked ? String(stacked + 1) : "#count"), isInteger: true },
    ],
  };
  const features = [
    ...blocks("seed", "Seed", [0]),
    pattern,
    ...blocks("rail", "Rail", [0.5]).map((f) => ({
      ...f,
      parameters: f.parameters.map((p) =>
        gap && "parameterId" in p && p.parameterId === "depth"
          ? { ...p, expression: "(3 - #count) * 5 mm" }
          : p,
      ),
    })),
  ];
  const seed = yield* importParts(new Map([[mine, features]]), tables);
  const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
  const copies = stacked === 3 ? ["copy", "middle", "end"] : stacked ? ["copy", "end"] : ["copy"];
  const ids = ["original", ...copies, "extra"];
  const shape = withPartDetails(
    yield* (yield* FileSystem.FileSystem).readFile(file!),
    (part, header) => {
      return { ...part, partId: ids[header.parts.indexOf(part)]! };
    },
    { solids: ids, createdBy: { seed: ["original"], row: copies, rail: ["extra"] } },
  );
  return yield* connect(
    gap ? [...features, unbuilt("opaque")] : features,
    tables,
    undefined,
    shape,
  );
});

// At the center of a 6 mm slab the two nearest surfaces can tie even
// though only one solid contains the point. Keep both saved picks independent.
for (const spacing of [6, 6.5, 12])
  live(`direct deletion of stacked slabs at ${spacing} mm spacing`, () =>
    Effect.gen(function* () {
      const agent = yield* patterned(false, spacing, 2);
      yield* agent.call("cad_edit", {
        revision: 1,
        edits: ["copy", "end"].map((part) => ({ action: "deletePart", part })),
      });
      yield* agent.build;
      const draft = agent.drafts.get(mine)!;
      const picks = draft.workingFeatures.slice(-2).map(({ parameters }) => {
        const point = /vector\(([^)]+)\)/.exec(JSON.stringify(parameters));
        return point?.[1]?.split(",").map(Number);
      });
      expect(agent.drawnParts().map((p) => p.name)).toEqual(["Seed", "Rail"]);
      // A 0.5 mm gap is still inside the two mesh margins. With a
      // clear gap both centers should remain available.
      expect(picks.map((p) => p?.[2])).toEqual(
        spacing === 12 ? [15, 27] : [spacing, spacing * 2 + 6],
      );
    }),
  );

live("direct deletion can clear a stack in order but refuses its middle alone", () =>
  Effect.gen(function* () {
    const agent = yield* patterned(false, 6, 3);
    const remove = (part: string) => ({ action: "deletePart", part });
    expect(yield* agent.refusal("cad_edit", { revision: 1, edits: [remove("middle")] })).toMatch(
      /distinguish/,
    );
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: ["copy", "middle", "end"].map(remove),
    });
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Seed", "Rail"]);
    expect(saved.warning).toMatch(/restored part.*deleted too/i);
  }),
);

// Two tangent cylinders of radius 100 mm. Their inscribed meshes put the
// shared tangent between vertices, leaving an apparent gap of 1.71 mm.
live("direct deletion avoids a false gap between coarse cylinders", () =>
  Effect.gen(function* () {
    const ids = ["left", "right"];
    const shape = writeModelFile(
      ids.map((id, side) => {
        const positions: number[] = [];
        const indices: number[] = [];
        for (let i = 0; i < 24; i++) {
          const angle = ((i + 0.5) * Math.PI) / 12;
          for (const z of [0, 0.205])
            positions.push(side * 0.2 + 0.1 * Math.cos(angle), 0.1 * Math.sin(angle), z);
          const a = 2 * i,
            b = (a + 2) % 48;
          indices.push(a, b, a + 1, a + 1, b, b + 1);
          if (i > 0 && b !== 0) indices.push(0, b, a, 1, a + 1, b + 1);
        }
        return {
          id,
          name: id,
          positions,
          indices,
          normals: positions.map((_, i) => (i % 3 === 2 ? 1 : 0)),
          faces: [{ id, color: [1, 2, 3, 255] as const }],
          faceEnds: [indices.length],
          faceVertexEnds: [positions.length / 3],
        };
      }),
      new Map(),
      {
        partColors: {},
        faceFeatureIds: {},
        solidParts: { left: true, right: true },
        bodyQueries: { solids: ids, createdBy: { pair: ids } },
      },
    );
    const agent = yield* connect(
      [{ featureId: "pair", featureType: "importDerived", name: "Pair", parameters: [] }],
      [],
      undefined,
      shape,
    );
    yield* agent.call("cad_edit", { revision: 1, edits: [{ action: "deletePart", part: "left" }] });
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.partId)).toEqual(["right"]);
    const pick = JSON.stringify(agent.drafts.get(mine)!.workingFeatures.at(-1)!.parameters);
    const [x, y] = /vector\(([^)]+)\)/.exec(pick)![1]!.split(",").map(Number);
    expect(Math.hypot(x!, y!)).toBeCloseTo(100);
  }),
);

// A vertex on the shared face would also delete the new copy in one direction.
for (const spacing of [100, 60, -60])
  live(`direct deletion of a sole pattern copy keeps a later copy at ${spacing} mm spacing`, () =>
    Effect.gen(function* () {
      const agent = yield* patterned(false, spacing);
      const first = yield* agent.call("cad_edit", {
        revision: 1,
        edits: [{ action: "deletePart", part: "copy" }],
      });
      yield* agent.build;
      expect(agent.drawnParts().map((p) => p.name)).toEqual(["Seed", "Rail"]);
      const second = yield* agent.call("cad_edit", {
        revision: first.revision,
        edits: [setSpan("3", { name: "count" })],
      });
      yield* agent.build;
      expect(
        agent
          .drawnParts()
          .map((p) => p.name)
          .sort(),
      ).toEqual(["Rail", "Row", "Seed"]);
      expect(agent.drawnParts().find((p) => p.name === "Row")?.transform[12]).toBeCloseTo(
        0.03 + (2 * spacing) / 1000,
      );
      expect(first.warning).toMatch(/position.*size/i);
      expect(second.problems).toEqual([]);
    }),
  );

// The rail disappears as the row gains a copy. A named gap can keep the
// picture usable, but a bare query for that row would now delete both copies.
live("a size change adding another pattern copy cannot broaden a deletion", () =>
  Effect.gen(function* () {
    const agent = yield* patterned(true);
    let preview: CadLocalResult | undefined;
    agent.picture((result) => {
      if (result.draftRevision === 2) preview = result;
      return result;
    });
    const change = setSpan("3", { name: "count" });
    const remove = { action: "deletePart", part: "copy" };
    expect(yield* agent.refusal("cad_edit", { revision: 1, edits: [change, remove] })).toMatch(
      /size edit may add another part/i,
    );
    expect(agent.drafts.get(mine)?.revision).toBe(1);
    const saved = yield* agent.call("cad_edit", { revision: 1, edits: [change] });
    yield* agent.build;
    yield* agent.call("cad_check");
    expect(preview?.coverage?.sizes[0]?.missingParts).toEqual(["Rail"]);
    expect(preview?.partly?.made).toEqual([{ partId: expect.any(String), name: "Row" }]);
    expect(agent.drawnParts().map((p) => p.partId)).toContain("copy");
    expect(yield* agent.refusal("cad_edit", { revision: saved.revision, edits: [remove] })).toMatch(
      /nothing was saved/i,
    );
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

const sizedPost = () =>
  blocks("post", "Post", [0.3]).map((f) => ({
    ...f,
    parameters: f.parameters.map((p) =>
      "parameterId" in p && p.parameterId === "depth" ? { ...p, expression: "#span" } : p,
    ),
  }));

for (const first of ["deletion", "addition"] as const)
  live("direct deletion on a complete rebuild after a size change and " + first, () =>
    Effect.gen(function* () {
      const features = [
        ...blocks("left", "Left", [0]),
        ...blocks("right", "Right", [0.1]),
        ...sizedPost(),
      ];
      const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
      const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
      const agent = yield* connect(
        features,
        [sizes],
        undefined,
        yield* (yield* FileSystem.FileSystem).readFile(file!),
      );
      const pick = (part: string) => ({ action: "deletePart", part });
      if (first === "deletion")
        yield* agent.call("cad_edit", { revision: 1, edits: [pick("Left")] });
      const resized = yield* agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [
          setSpan("100 mm"),
          ...(first === "addition" ? adding(...blocks("extra", "Extra", [0.2])) : []),
        ],
      });
      yield* agent.build;
      let rebuilt: CadLocalResult | undefined;
      agent.picture((r) => (rebuilt = r));
      yield* agent.call("cad_check");
      expect(rebuilt?.stop).toBeNull();
      expect(rebuilt?.modelId).toBeTruthy();
      expect(rebuilt?.partly).toBeUndefined();
      const removed = yield* agent.call("cad_edit", {
        revision: resized.revision,
        edits: [pick("Right")],
      });
      expect(removed.warning).toMatch(/picked by position/i);
      yield* agent.build;
      expect(
        agent
          .drawnParts()
          .map((p) => p.name)
          .sort(),
      ).toEqual(first === "deletion" ? ["Post"] : ["Extra", "Left", "Post"]);
    }),
  );

// The omitted custom feature can read a size implicitly. Its effect on a
// position pick is unknown in either order. Save exactly the same query.
const resizedLugs = Effect.fn("resizedLugs")(function* (
  kind: "blocks" | "import" | "doubtful" | "edited" | "adjacent" | "stacked" = "blocks",
  extra: readonly object[] = [],
  input?: string,
  rail = false,
) {
  const siblings = kind === "blocks" || kind === "import" ? ["a", "b"] : ["a", "b", "sibling"];
  const ids = [...siblings, "c", ...(rail ? ["d"] : [])];
  const lugs = blocks(
    "lugs",
    "Lugs",
    siblings.map((_, i) => i / 10),
  );
  const post = [...sizedPost(), ...(rail ? blocks("rail", "Rail", [0.5]) : [])];
  const seed = yield* importParts(new Map([[mine, [...lugs, ...post]]]), [sizes]);
  const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
  const shape = withPartDetails(
    yield* (yield* FileSystem.FileSystem).readFile(file!),
    (part, header) => {
      const partId = ids[header.parts.indexOf(part)]!;
      if (kind === "stacked" && partId !== "c") {
        const first = header.parts[0]!;
        const z = first.transform[14]! + siblings.indexOf(partId) * 0.006;
        return { ...first, partId, transform: first.transform.with(14, z) };
      }
      return {
        ...part,
        partId,
        ...(kind === "doubtful" &&
          partId === "a" && {
            faceFeatureIds: part.faceFeatureIds.map((makers, i) =>
              i === 0 ? [OnshapeFeatureId.make("lugs"), OnshapeFeatureId.make("opaque")] : makers,
            ),
          }),
      };
    },
    { solids: ids, createdBy: { lugs: siblings, post: ["c"], ...(rail && { rail: ["d"] }) } },
  );
  const asImport = kind !== "blocks";
  const maker = asImport
    ? [
        {
          btType: "BTMFeature-134",
          featureId: "lugs",
          featureType: "importDerived",
          name: "Fixed parts",
          parameters: input ? [quantity("offset", input)] : [],
        },
      ]
    : lugs;
  const opaque =
    kind === "edited"
      ? { ...unbuilt("opaque"), parameters: [quantity("offset", "#span")] }
      : unbuilt("opaque");
  return yield* connect([...maker, ...extra, opaque, ...post], [sizes], undefined, shape);
});

it.effect("direct deletion replay stays unchecked after another size edit and reopening", () =>
  Effect.gen(function* () {
    const saved = yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("adjacent");
        yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
        yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("120 mm"), addGuide] });
        yield* agent.build;
        yield* agent.call("cad_edit", { revision: 3, steps: "delete b" });
        yield* agent.call("cad_edit", { revision: 4, edits: [setSpan("130 mm")] });
        yield* agent.build;
        expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toMatch(/couldn.t be checked/i);
        return agent.drafts.get(mine)!;
      }),
    );
    yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("adjacent");
        yield* agent.copies.mirror.updateDraft(
          {
            threadId: mine,
            revision: 1,
            operations: saved.operations,
            variableChanges: saved.variableChanges,
          },
          "user",
        );
        yield* agent.build;
        let pic: CadLocalResult | undefined;
        agent.picture((r) => (pic = r));
        yield* agent.call("cad_check");
        expect(pic?.coverage?.features).toContainEqual(
          expect.objectContaining({ featureId: "deletePart2", drawn: true, unchecked: true }),
        );
        expect(agent.drawnParts().map((p) => p.partId)).not.toContain("b");
      }),
    );
  }),
);
const addGuide = {
  action: "add",
  afterFeatureId: "lugs",
  feature: {
    btType: "BTMFeature-134",
    featureType: "cPlane",
    featureId: "guide",
    name: "Guide",
    parameters: [
      {
        btType: "BTMParameterEnum-145",
        parameterId: "cplaneType",
        value: "OFFSET",
        enumName: "CPlaneType",
      },
      query("entities", 'query=qCreatedBy(makeId("Top"), EntityType.FACE);'),
      quantity("offset", "4 mm"),
    ],
  },
};
const sendFirst = /send and sync these edits first, then delete the part.*nothing was saved/i;
// Moving the import by one module puts a different body under the old
// pick. A cut can split the body even if the import itself stays fixed.
for (const change of ["import offset", "cut depth", "cut sketch", "plane only"]) {
  live("direct deletion advice after changing " + change, () =>
    Effect.gen(function* () {
      const fixedParts = {
        btType: "BTMFeature-134",
        featureId: "imported",
        featureType: "importDerived",
        name: "Fixed parts",
        parameters: [quantity("offset", "0 mm")],
      };
      const cut = blocks("cut", "Cut", [0.45]).map((f) => ({
        ...f,
        parameters: f.parameters.map((p) =>
          "parameterId" in p && p.parameterId === "operationType" ? { ...p, value: "REMOVE" } : p,
        ),
      }));
      const agent = yield* connect(
        [fixedParts, ...(change.startsWith("cut") ? cut : [])],
        [sizes],
        undefined,
        yield* importedShape(),
      );
      const edit =
        change === "import offset"
          ? update("imported", quantity("offset", "100 mm"))
          : change === "cut depth"
            ? update("cut", quantity("depth", "#span / 2"))
            : change === "cut sketch"
              ? {
                  action: "update",
                  featureId: "cutSketch",
                  changes: {
                    entities: blocks("cut", "Cut", [0.12]).find((f) => "entities" in f)!.entities,
                  },
                }
              : { ...addGuide, afterFeatureId: "imported" };
      yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("120 mm"), edit] });
      yield* agent.build;
      const before = agent.drafts.get(mine)!;
      const why = yield* agent.refusal("cad_edit", { revision: 2, steps: "delete other" });
      if (change === "plane only") expect(why).toMatch(/restore.*deletePart.*reapply/i);
      else {
        expect(why).toMatch(sendFirst);
        expect(why).not.toMatch(/restore|reapply/i);
      }
      expect(agent.drafts.get(mine)).toEqual(before);
    }),
  );
}
for (const earlier of [false, true])
  live("direct deletion checks a skipped size input even with a plane, prior pick " + earlier, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("edited");
      const current = () => agent.drafts.get(mine)!;
      if (earlier) yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
      yield* agent.call("cad_edit", {
        revision: current().revision,
        edits: [setSpan("120 mm"), addGuide],
      });
      yield* agent.build;
      const before = current();
      expect(
        yield* agent.refusal("cad_edit", { revision: before.revision, steps: "delete b" }),
      ).toMatch(sendFirst);
      expect(current()).toEqual(before);
    }),
  );

live("direct deletion cannot replay past custom code that reads the imported bodies", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("adjacent", [
      {
        ...unbuilt("hidden"),
        parameters: [query("entities", 'query=qCreatedBy(makeId("lugs"), EntityType.BODY);')],
      },
    ]);
    yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
    yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("120 mm"), addGuide] });
    yield* agent.build;
    expect(yield* agent.refusal("cad_edit", { revision: 3, steps: "delete b" })).toMatch(sendFirst);
    expect(agent.drafts.get(mine)!.revision).toBe(3);
  }),
);

for (const [kind, edit, steps] of [
  ["removed extrude", { action: "delete", featureId: "rail" }, "delete b"],
  ["removed custom", { action: "delete", featureId: "opaque" }, "delete b"],
  [
    "added custom",
    {
      action: "add",
      afterFeatureId: "lugs",
      feature: { ...unbuilt("extra"), namespace: "d1::e1::m1" },
    },
    "delete b",
  ],
  [
    "suppressed extrude",
    { action: "update", featureId: "rail", changes: { suppressed: true } },
    "delete b",
  ],
  ["extruded target", addGuide, "delete d"],
  ["two picks", addGuide, "delete a\ndelete b"],
] as const)
  live("direct deletion guards the replay with " + kind, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("adjacent", [], undefined, true);
      yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("120 mm"), edit] });
      yield* agent.build;
      const before = agent.drafts.get(mine)!;
      expect(yield* agent.refusal("cad_edit", { revision: 2, steps })).toMatch(sendFirst);
      expect(agent.drafts.get(mine)).toEqual(before);
    }),
  );
for (const source of ["#span", "2 * #half", "import input", "indirect import input"]) {
  live("direct deletion after an unrelated plane cannot bypass " + source, () =>
    Effect.gen(function* () {
      const moving = {
        btType: "BTMFeature-134",
        featureId: "shift",
        featureType: "transform",
        name: "Shift",
        parameters: [
          query("entities", 'query=qCreatedBy(makeId("lugs"), EntityType.BODY);'),
          { ...choice("transformType", "TRANSLATION_3D"), enumName: "TransformType" },
          { btType: "BTMParameterBoolean-144", parameterId: "makeCopy", value: false },
          quantity("dx", source),
          quantity("dy", "0 mm"),
          quantity("dz", "0 mm"),
        ],
      };
      const agent = source.endsWith("import input")
        ? yield* resizedLugs("adjacent", [], source === "import input" ? "#span" : "#half")
        : yield* resizedLugs("adjacent", [moving]);
      yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("180 mm"), addGuide] });
      yield* agent.build;
      const before = agent.drafts.get(mine)!;
      expect(yield* agent.refusal("cad_edit", { revision: 2, steps: "delete b" })).toMatch(
        sendFirst,
      );
      expect(agent.drafts.get(mine)).toEqual(before);
      if (source === "#span") {
        yield* agent.call("cad_edit", {
          revision: 2,
          edits: [setSpan("80 mm"), { action: "delete", featureId: "guide" }],
        });
        yield* agent.call("cad_edit", { revision: 3, steps: "delete b" });
        const reapplied = yield* agent.call("cad_edit", {
          revision: 4,
          edits: [setSpan("180 mm"), addGuide],
        });
        expect(reapplied.warning).toMatch(/wrong part/i);
      }
    }),
  );
}
for (const kind of ["circularPattern", "splitPart", "booleanBodies", "removed"]) {
  live("direct deletion cannot cross changed " + kind, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("adjacent", [
        {
          btType: "BTMFeature-134",
          featureId: "cut",
          name: "Cut",
          featureType: kind,
          parameters: [query("entities", 'query=qCreatedBy(makeId("lugs"), EntityType.BODY);')],
        },
      ]);
      const change =
        kind === "removed"
          ? { action: "delete", featureId: "cut" }
          : { action: "update", featureId: "cut", changes: { name: "Edited cut" } };
      yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("180 mm"), change] });
      yield* agent.build;
      expect(yield* agent.refusal("cad_edit", { revision: 2, steps: "delete b" })).toMatch(
        sendFirst,
      );
    }),
  );
}
live("direct deletion cannot use a touching sibling after a plane edit", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("stacked");
    yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
    yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("120 mm"), addGuide] });
    yield* agent.build;
    expect(yield* agent.refusal("cad_edit", { revision: 3, steps: "delete b" })).toMatch(
      /too close to distinguish/i,
    );
  }),
);
live("direct deletion replay cannot overwrite a concurrent size edit", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("adjacent");
    yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
    yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("120 mm"), addGuide] });
    yield* agent.build;
    agent.holdStart(
      Effect.gen(function* () {
        agent.holdStart(Effect.void);
        yield* agent.copies.mirror
          .updateDraft({ threadId: mine, revision: 3, operations: [], variableChanges: [] }, "user")
          .pipe(Effect.orDie);
      }),
    );
    expect(yield* agent.refusal("cad_edit", { revision: 3, steps: "delete b" })).toMatch(
      /draft changed/i,
    );
    expect(agent.drafts.get(mine)!.revision).toBe(4);
  }),
);
for (const makeCopy of [false, true])
  live("direct deletion cannot replay a size change across a " + (makeCopy ? "copy" : "move"), () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("adjacent");
      const feature = {
        btType: "BTMFeature-134",
        featureId: "shift",
        featureType: "transform",
        name: "Shift",
        parameters: [
          query("entities", 'query=qCreatedBy(makeId("lugs"), EntityType.BODY);'),
          { ...choice("transformType", "TRANSLATION_3D"), enumName: "TransformType" },
          { btType: "BTMParameterBoolean-144", parameterId: "makeCopy", value: makeCopy },
          quantity("dx", "25 mm"),
          quantity("dy", "0 mm"),
          quantity("dz", "0 mm"),
        ],
      };
      yield* agent.call("cad_edit", {
        revision: 1,
        edits: [setSpan("115 mm"), { action: "add", feature }],
      });
      yield* agent.build;
      expect(yield* agent.refusal("cad_edit", { revision: 2, steps: "delete b" })).toMatch(
        sendFirst,
      );
      expect(agent.drafts.get(mine)!.revision).toBe(2);
    }),
  );

for (const features of [false, true])
  live(
    "direct deletion in one save after " +
      (features ? "plane, depth and offset edits" : "multiple sizes"),
    () =>
      Effect.gen(function* () {
        const agent = yield* resizedLugs(features ? "adjacent" : "edited");
        const pick = (part: string) => ({ action: "deletePart", part });
        const edit = (...edits: object[]) =>
          agent.call("cad_edit", { revision: agent.drafts.get(mine)!.revision, edits });
        const changes = [
          setSpan("110 mm"),
          setSpan("4 mm", { name: "thk" }),
          ...(features
            ? [
                addGuide,
                update("post", quantity("depth", "#span + #thk")),
                update("guide", quantity("offset", "#span - #thk")),
              ]
            : []),
        ];
        yield* edit(pick("a"));
        yield* agent.build;
        const verified = agent.drafts.get(mine)!;
        yield* edit(...changes);
        yield* agent.build;
        const before = agent.drafts.get(mine)!;
        const direct = yield* edit(pick("b"));
        expect(direct.revision).toBe(before.revision + 1);
        expect(direct.warning).toMatch(/couldn.t be checked/i);
        expect((yield* agent.history)[0]?.undoTo).toBe(before.revision);
        yield* agent.build;
        const saved = agent.drafts.get(mine)!;
        const parts = agent.drawnParts();
        expect(parts.map((p) => p.name)).toEqual(["Lugs", "Post"]);
        expect(parts[0]?.partId).toBe("sibling");
        expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toMatch(/couldn.t be checked/i);
        yield* agent.editAsUser(diffFeatures(saved.workingFeatures, before.workingFeatures));
        const contents = ({
          workingFeatures,
          operations,
          variableChanges,
          partLooks,
          otherParts,
        }: CadDraft) => ({ workingFeatures, operations, variableChanges, partLooks, otherParts });
        expect(contents(agent.drafts.get(mine)!)).toEqual(contents(before));
        yield* agent.copies.mirror.updateDraft(
          {
            threadId: mine,
            revision: saved.revision + 1,
            operations: diffFeatures(before.workingFeatures, verified.workingFeatures),
            variableChanges: [],
          },
          "user",
        );
        yield* agent.build;
        yield* agent.call("cad_edit", { revision: saved.revision + 2, edits: [pick("b")] });
        yield* edit(...changes);
        yield* agent.build;
        expect(contents(agent.drafts.get(mine)!)).toEqual(contents(saved));
        expect(agent.drawnParts()).toEqual(parts);
      }),
  );

// The worker can build the lugs, but the skipped feature shares a face
// with the imported frame. A pick across the entire studio cannot be replayed.
const extrudedLugs = Effect.fn("extrudedLugs")(function* () {
  const lugs = blocks("lugs", "Lugs", [0, 0.1, 0.2]);
  const post = sizedPost();
  const features = [...lugs, ...blocks("frame", "Frame", [0.5]), ...post];
  const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
  const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
  const ids = ["a", "b", "sibling", "frame", "post"];
  const shape = withPartDetails(
    yield* (yield* FileSystem.FileSystem).readFile(file!),
    (part, header) => {
      const partId = ids[header.parts.indexOf(part)]!;
      if (partId !== "frame") return { ...part, partId };
      return {
        ...part,
        partId,
        faceFeatureIds: part.faceFeatureIds.map((makers, i) =>
          i === 0 ? [OnshapeFeatureId.make("frame"), OnshapeFeatureId.make("opaque")] : makers,
        ),
      };
    },
    { solids: ids, createdBy: { lugs: ids.slice(0, 3), frame: ["frame"], post: ["post"] } },
  );
  const frame = {
    btType: "BTMFeature-134",
    featureId: "frame",
    featureType: "importDerived",
    name: "Frame",
    parameters: [],
  };
  return yield* connect([...lugs, frame, unbuilt("opaque"), ...post], [sizes], undefined, shape);
});

live("direct deletion of an extruded lug preserves the drawing and notices", () =>
  Effect.gen(function* () {
    const agent = yield* extrudedLugs();
    yield* agent.call("cad_edit", { revision: 1, edits: [{ action: "deletePart", part: "a" }] });
    yield* agent.build;
    let picture: CadLocalResult | undefined;
    agent.picture((r) => (picture = r));
    const check = yield* agent.call("cad_check");
    expect(picture?.partly).toMatchObject({ made: [], doubtful: [], leftOut: [] });
    expect(picture?.partly?.bodyPreview).toBeUndefined();
    expect(picture?.coverage?.features).toEqual([
      { featureId: "deletePart1", name: "Delete Lugs", drawn: true },
    ]);
    expect(check.rebuilt).toEqual(['Drawn locally: "Delete Lugs"']);
    expect(check.notChecked).toEqual(["Sizes measure the local drawing only."]);
    expect(check.problems).toEqual([]);
    expect(agent.drawnParts().map((p) => p.partId)).toEqual(["b", "sibling", "frame", "post"]);
  }),
);

live("direct deletion of two extruded lugs keeps both gone through a size change", () =>
  Effect.gen(function* () {
    const agent = yield* extrudedLugs();
    const pick = (part: string) => ({ action: "deletePart", part });
    yield* agent.call("cad_edit", { revision: 1, edits: [pick("a")] });
    yield* agent.build;
    yield* agent.call("cad_edit", { revision: 2, edits: [pick("b")] });
    yield* agent.build;
    expect(JSON.stringify(agent.drafts.get(mine)!.workingFeatures.at(-1))).toMatch(
      /qClosestTo.*qCreatedBy.*lugs/,
    );
    yield* agent.call("cad_edit", { revision: 3, edits: [setSpan("120 mm")] });
    yield* agent.build;
    let picture: CadLocalResult | undefined;
    agent.picture((r) => (picture = r));
    yield* agent.call("cad_check");
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Lugs", "Frame", "Post"]);
    expect(agent.drawnParts()[0]?.partId).toBe("sibling");
    expect(picture?.coverage?.features).toMatchObject([
      { drawn: true, unchecked: true },
      { drawn: true, unchecked: true },
    ]);
    yield* agent.call("cad_edit", { revision: 4, edits: [pick("sibling")] });
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Frame", "Post"]);
  }),
);

it.effect("direct deletion keeps only surviving creator answers after Undo and reopening", () =>
  Effect.gen(function* () {
    const expected = { solids: ["b", "c"], createdBy: { lugs: ["b"], post: ["c"] } };
    const saved = yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("import");
        const pick = (part: string) => ({ action: "deletePart", part });
        yield* agent.call("cad_edit", { revision: 1, edits: [pick("a")] });
        const before = agent.drafts.get(mine)!;
        yield* agent.call("cad_edit", { revision: 2, edits: [pick("b")] });
        yield* agent.build;
        expect(agent.drawnQueries()?.createdBy.lugs).toEqual([]);
        const after = agent.drafts.get(mine)!;
        yield* agent.editAsUser(diffFeatures(after.workingFeatures, before.workingFeatures));
        yield* agent.build;
        expect(agent.drawnQueries()).toEqual(expected);
        return agent.drafts.get(mine)!;
      }),
    );
    yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("import");
        yield* agent.editAsUser(saved.operations);
        yield* agent.build;
        expect(agent.drawnQueries()).toEqual(expected);
      }),
    );
  }),
);

for (const layout of ["adjacent", "stacked"] as const)
  live(`direct deletion of two ${layout} imported parts before resizing and picking a third`, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs(layout);
      const pick = (part: string) => ({ action: "deletePart", part });
      yield* agent.call("cad_edit", { revision: 1, edits: [pick("a")] });
      yield* agent.build;
      yield* agent.call("cad_edit", { revision: 2, edits: [pick("b")] });
      const second = agent.drafts.get(mine)!.workingFeatures.at(-1);
      expect(JSON.stringify(second)).toMatch(/qClosestTo.*qCreatedBy.*lugs/);
      yield* agent.call("cad_edit", { revision: 3, edits: [setSpan("120 mm")] });
      yield* agent.build;
      let preview: CadLocalResult | undefined;
      agent.picture((r) => (preview = r));
      yield* agent.call("cad_check");
      expect(preview?.coverage?.features).toMatchObject([
        { drawn: true, unchecked: true },
        { drawn: true, unchecked: true },
      ]);
      expect(agent.drawnParts()).toHaveLength(2);
      const third = { revision: 4, edits: [pick("sibling")] };
      if (layout === "stacked") {
        // The middle slab can only be picked after removing the bottom one.
        expect(yield* agent.refusal("cad_edit", third)).toMatch(/earlier deletion/i);
        expect(agent.drafts.get(mine)!.revision).toBe(4);
      } else {
        yield* agent.call("cad_edit", third);
        yield* agent.build;
        expect(agent.drawnParts().map((p) => p.name)).toEqual(["Post"]);
      }
    }),
  );

for (const deleted of [false, true])
  live(`direct deletion after resize with a doubtful ${deleted ? "deleted" : "live"} sibling`, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("doubtful");
      const pick = (part: string) => ({ action: "deletePart", part });
      if (deleted) yield* agent.call("cad_edit", { revision: 1, edits: [pick("a")] });
      const { revision } = yield* agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [setSpan("120 mm")],
      });
      yield* agent.build;
      let preview: CadLocalResult | undefined;
      agent.picture((r) => (preview = r));
      yield* agent.call("cad_check");
      const drawn = agent.drawnParts().map((p) => p.partId);
      expect(drawn).toEqual(expect.arrayContaining(["b", "sibling"]));
      expect(drawn.includes("a")).toBe(!deleted);
      if (deleted) {
        expect(preview?.coverage?.features).toMatchObject([{ drawn: true, unchecked: true }]);
      } else {
        expect(preview?.partly?.doubtful).toMatchObject([{ partId: "a" }]);
      }
      const second = { revision, edits: [pick("b")] };
      if (deleted) {
        expect(yield* agent.refusal("cad_edit", second)).toMatch(sendFirst);
        expect(agent.drafts.get(mine)!.revision).toBe(revision);
      } else {
        expect(yield* agent.refusal("cad_edit", second)).toMatch(
          /another part this pick depends on/i,
        );
        expect(agent.drafts.get(mine)!.revision).toBe(revision);
      }
    }),
  );

it.effect("direct deletion of another imported sibling after a size change and restart", () =>
  Effect.gen(function* () {
    const pick = (part: string) => ({ action: "deletePart", part });
    const saved = yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("import");
        yield* agent.call("cad_edit", { revision: 1, edits: [pick("a")] });
        yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("120 mm")] });
        yield* agent.build;
        const before = agent.drafts.get(mine)!;
        for (const part of ["a", "c"]) {
          expect(yield* agent.refusal("cad_edit", { revision: 3, edits: [pick(part)] })).toMatch(
            /nothing was saved/i,
          );
        }
        const second = yield* agent.call("cad_edit", { revision: 3, edits: [pick("b")] });
        expect(second.warning).toMatch(/position on the synced model/i);
        expect(second.warning).not.toMatch(/mirror/);
        yield* agent.build;
        expect(agent.drawnParts()).toHaveLength(1);
        return before;
      }),
    );
    // A fresh service starts with the saved draft, without a cached selection.
    yield* inScope(
      Effect.gen(function* () {
        const agent = yield* resizedLugs("import");
        const { revision } = yield* agent.copies.mirror.updateDraft(
          {
            threadId: mine,
            revision: 1,
            operations: saved.operations,
            variableChanges: saved.variableChanges,
          },
          "user",
        );
        yield* agent.build;
        const remove = { revision, edits: [pick("b")] };
        agent.picture((r) =>
          r.coverage
            ? {
                ...r,
                coverage: {
                  ...r.coverage,
                  features: r.coverage.features.map((f) => ({ ...f, drawn: false })),
                },
              }
            : r,
        );
        expect(yield* agent.refusal("cad_edit", remove)).toMatch(/nothing was saved/i);
        agent.picture((r) => r);
        const second = yield* agent.call("cad_edit", remove);
        expect(second.revision).toBe(revision + 1);
        yield* agent.build;
        expect(agent.drawnParts()).toHaveLength(1);
      }),
    );
  }),
);

live("direct deletion after resizing matches resetting the size, deleting and resizing again", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs();
    const resize = (expression: string) =>
      agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [setSpan(expression)],
      });
    let preview: CadLocalResult | undefined;
    agent.picture((result) => {
      if (result.draftRevision === 2) preview = result;
      return result;
    });
    yield* resize("120 mm");
    yield* agent.build;
    yield* agent.call("cad_check");
    expect(preview?.partly?.level).toBe("probable");
    expect(preview?.partly?.features).toContainEqual(
      expect.objectContaining({ featureId: "opaque", status: "NOT_BUILT" }),
    );
    expect(preview?.partly?.made).toMatchObject([{ syncedPartId: "c" }]);
    const run = Effect.fnUntraced(function* (reset: boolean) {
      if (reset) yield* resize("80 mm");
      const deleted = yield* agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [{ action: "deletePart", part: "a" }],
      });
      if (reset) yield* resize("120 mm");
      const { operations, workingFeatures, variableChanges, partLooks } = agent.drafts.get(mine)!;
      expect(deleted.warning).toBe(
        reset
          ? "Picked by position. A later size change can change which part is deleted. A new or restored part at that position can be deleted too."
          : "Picked by position on the synced model. The size change already in this draft, or a later one, can change which part is deleted. A new or restored part at that position can be deleted too.",
      );
      expect(variableChanges).toMatchObject([{ expression: "120 mm" }]);
      expect(JSON.stringify(operations)).toMatch(/qClosestTo.*qCreatedBy.*lugs/);
      return { operations, workingFeatures, variableChanges, partLooks };
    });
    const direct = yield* run(false);
    yield* agent.editAsUser([
      { _tag: "delete-feature", featureId: OnshapeFeatureId.make("deletePart1") },
    ]);
    expect(direct).toEqual(yield* run(true));
    yield* agent.editAsUser([
      { _tag: "delete-feature", featureId: OnshapeFeatureId.make("deletePart1") },
    ]);
    yield* resize("80 mm");
    yield* agent.build;
    const before = agent.drafts.get(mine)!;
    const revision = before.revision;
    const shown = agent.drawnParts();
    const remove = (part: string) => ({ action: "deletePart", part });
    const change = setSpan("120 mm");
    for (const edits of [
      [remove("a"), change, remove("c")],
      [remove("a"), setSpan("120 mm", { name: "missing" })],
    ]) {
      expect(yield* agent.refusal("cad_edit", { revision, edits })).toMatch(/nothing was saved/i);
      expect(agent.drafts.get(mine)).toEqual(before);
      expect(agent.drawnParts()).toEqual(shown);
    }
    const saved = yield* agent.call("cad_edit", { revision, edits: [change, remove("a")] });
    expect(saved.revision).toBe(revision + 1);
    expect(saved.warning).toMatch(/position on the synced model.*size change/i);
    expect(agent.drafts.get(mine)).toMatchObject({
      operations: direct.operations,
      workingFeatures: direct.workingFeatures,
      variableChanges: direct.variableChanges,
    });
  }),
);

live("direct deletion after Undo back to the starting drawing rechecks the restored result", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts(false, [sizes], unbuilt("imported"));
    const first = yield* agent.call("cad_edit", { revision: 1, steps: "delete third" });
    const second = yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: [setSpan("120 mm")],
    });
    yield* agent.build;
    const undone = yield* agent.copies.mirror.updateDraft(
      { threadId: mine, revision: second.revision, operations: [], variableChanges: [] },
      "user",
    );
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.partId)).toEqual(["KTxB", "other", "restored:copy"]);
    let display: CadLocalResult | undefined;
    agent.picture((result) => {
      if (result.draftRevision === undone.revision) display = result;
      return result;
    });
    yield* agent.call("cad_check");
    expect(display?.modelId).toBeNull();
    expect(display?.partly).toBeUndefined();
    const saved = yield* agent.call("cad_edit", {
      revision: undone.revision,
      steps: "delete KTxB",
    });
    yield* agent.build;
    expect(saved.warning).toMatch(/position/i);
    expect(agent.drawnParts().map((p) => p.partId)).toEqual(["other", "restored:copy"]);
  }),
);

// Raising the post leaves the imported modules in place. A sibling that
// might move nearer still makes a position pick unsafe.
live("direct deletion after a height change only uses unchanged synced parts", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts(false, [
      { ...sizes, variables: [size("postSpan", "5 in")] },
    ]);
    const raised = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [setSpan("9 in", { name: "postSpan" })],
    });
    yield* agent.build;
    const draft = agent.drafts.get(mine)!;
    const modelId = "9".repeat(64);
    const post = { name: "Post", partId: "raised", syncedPartId: "restored:copy" };
    const raisedShape = withPartDetails(agent.shape, (part) =>
      part.partId === post.syncedPartId ? { ...part, partId: post.partId, name: post.name } : part,
    );
    yield* agent.savePicture(modelId, raisedShape);
    const remove = (...parts: string[]) => ({
      revision: raised.revision,
      edits: parts.map((part) => ({ action: "deletePart", part })),
    });
    const show = (
      uncertainParts: string[] = [],
      doubtful: { partId: string; name: string }[] = [],
    ) =>
      agent.picture((r) =>
        r.draftRevision !== raised.revision
          ? r
          : {
              ...r,
              modelId: null,
              partly: {
                modelId,
                ...(uncertainParts.length ? { missesParts: true } : { level: "probable" as const }),
                made: [post],
                features: [],
                leftOut: [],
                doubtful,
              },
              coverage: {
                source: draft.manifest!.source,
                features: [],
                sizes: draft.variableChanges.map(({ elementId, name }) => ({
                  elementId,
                  name,
                  drawn: !uncertainParts.length,
                  uncertainParts,
                })),
              },
            },
      );
    show(["Module"]);
    expect.soft(yield* agent.refusal("cad_edit", remove("KTxB"))).toMatch(/size.*Module/i);
    show(["Side plate"]);
    expect.soft(yield* agent.refusal("cad_edit", remove("KTxB"))).toMatch(/size.*Module/i);
    show([], [{ partId: "other", name: "Module" }]);
    expect(yield* agent.refusal("cad_edit", remove("KTxB"))).toMatch(/nothing was saved/i);
    // A partial size drawing can still identify every body in this import.
    show(["Post"]);
    for (const id of [post.partId, post.syncedPartId]) {
      expect(yield* agent.refusal("cad_edit", remove("KTxB", id))).toMatch(/nothing was saved/i);
    }
    expect(agent.drafts.get(mine)).toEqual(draft);
    const deleted = yield* agent.call("cad_edit", remove("KTxB"));
    expect(deleted.warning).toMatch(/position on the synced model.*already in this draft/i);
    const after = agent.drafts.get(mine)!;
    expect(after.variableChanges).toEqual(draft.variableChanges);
    expect(JSON.stringify(after.workingFeatures.at(-1)!.parameters)).toMatch(
      /qClosestTo.*qCreatedBy.*imported/,
    );
  }),
);
for (const request of [
  { steps: "delete KTxB" },
  { steps: "delete part KTxB" },
  { part: "KTxB", steps: "delete" },
  { edits: [{ action: "deletePart", part: "KTxB" }] },
]) {
  live("direct deletion of one imported part " + JSON.stringify(request), () =>
    Effect.gen(function* () {
      const agent = yield* importedParts();
      const saved = yield* agent.call("cad_edit", { revision: 1, ...request });
      expect(saved.changes.join(" ")).toMatch(/Delete Module.*other parts/i);
      expect(saved.warning).toMatch(/position.*size/i);
      expect(saved.problems).toEqual([]);
      expect(
        agent
          .drawnParts()
          .map((p) => p.partId)
          .sort(),
      ).toEqual(["other", "restored:copy", "third"]);
      const added = agent.drafts.get(mine)!.workingFeatures.at(-1)!;
      expect(added).toMatchObject({ featureType: "deleteBodies", name: "Delete Module" });
      expect(JSON.stringify(added.parameters)).toMatch(
        /qClosestTo.*qBodyType.*qCreatedBy.*imported/,
      );
    }),
  );
}
live("direct deletion by exact name and restored id uses separate picks", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts();
    yield* agent.call("cad_edit", {
      revision: 1,
      steps: "delete Side plate\ndelete part restored:copy",
    });
    expect(
      agent
        .drawnParts()
        .map((p) => p.partId)
        .sort(),
    ).toEqual(["KTxB", "other"]);
    expect(JSON.stringify(agent.drafts.get(mine)!.workingFeatures.at(-1)!.parameters)).toMatch(
      /qClosestTo.*qEverything/,
    );
  }),
);
live("direct deletion refuses duplicate names, missing parts and stale edits atomically", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts();
    const before = agent.drafts.get(mine);
    expect(
      yield* agent.refusal("cad_edit", { revision: 1, steps: "delete KTxB\ndelete imported" }),
    ).toMatch(/separately/);
    expect(yield* agent.refusal("cad_edit", { revision: 1, steps: "delete Module" })).toMatch(
      /KTxB.*other/,
    );
    for (const steps of ["delete wrong", "delete body at 300,300,0"]) {
      const error = yield* agent.refusal("cad_edit", { revision: 1, steps });
      expect(error).toContain("cad_view");
      expect(error).not.toContain("There is imported");
    }
    expect(yield* agent.refusal("cad_edit", { revision: 0, steps: "delete KTxB" })).toMatch(
      /draft changed/i,
    );
    for (const part of ["KTxB", "wrong"]) {
      const edits = ["KTxB", part].map((name) => ({ action: "deletePart", part: name }));
      expect(yield* agent.refusal("cad_edit", { revision: 1, edits })).toMatch(
        /nothing was saved/i,
      );
    }
    expect(agent.drafts.get(mine)).toEqual(before);
  }),
);
live("direct deletion checks a batch in order and rejects an incomplete follow-up drawing", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts();
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: ["KTxB", "Side plate"].map((part) => ({ action: "deletePart", part })),
    });
    expect(
      agent
        .drawnParts()
        .map((p) => p.partId)
        .sort(),
    ).toEqual(["other", "restored:copy"]);
    const after = agent.drafts.get(mine);
    agent.picture((result) => ({
      ...result,
      partly: {
        modelId: result.partly?.modelId ?? result.modelId!,
        made: [],
        features: [],
        leftOut: [],
        doubtful: [{ partId: "other", name: "Module" }],
      },
    }));
    expect(
      yield* agent.refusal("cad_edit", { revision: saved.revision, steps: "delete other" }),
    ).toMatch(/complete drawing/);
    expect(agent.drafts.get(mine)).toEqual(after);
  }),
);
live("direct deletion uses a new part name after a looks-only change on a synced draft", () =>
  Effect.gen(function* () {
    const features = [...blocks("rail", "Rail", [0]), ...blocks("lid", "Lid", [0.2])];
    const seed = yield* importParts(new Map([[mine, features]]));
    const file = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
    const agent = yield* connect(
      features,
      [],
      undefined,
      yield* (yield* FileSystem.FileSystem).readFile(file!),
    );
    yield* agent.build;
    const named = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [naming("rail", "Side rail", { color: "#666666" }), naming("lid", "Rail")],
    });
    expect(named.notNamed).toBeUndefined();
    expect(agent.drafts.get(mine)?.operations).toEqual([]);
    expect(
      yield* agent.refusal("cad_edit", { revision: named.revision, steps: "delete part Rail" }),
    ).toContain("different part in the drawing");
    const saved = yield* agent.call("cad_edit", {
      revision: named.revision,
      steps: "delete part Side rail",
    });
    expect(saved.changes[0]).toContain("Delete Side rail");
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Rail"]);
  }),
);
live("direct deletion refuses an orphaned name after a sibling disappears but accepts the id", () =>
  Effect.gen(function* () {
    const agent = yield* emptyPart();
    const made = yield* agent.call("cad_edit", {
      revision: agent.revision,
      edits: adding(...blocks("pair", "Pad", [0, 0.1]), ...blocks("rail", "Rail", [0.3])),
    });
    const named = yield* agent.call("cad_edit", {
      revision: made.revision,
      edits: [naming("pair", "Rail", { number: 1 }), naming("pair", "Spare", { number: 2 })],
    });
    expect(named.notNamed).toBeUndefined();
    const trimmed = yield* agent.call("cad_edit", {
      revision: named.revision,
      steps: "delete part Spare",
    });
    expect(
      agent
        .drawnParts()
        .map((p) => p.name)
        .sort(),
    ).toEqual(["Pad", "Rail"]);
    const id = agent.drawnParts().find((p) => p.name === "Rail")!.partId;
    expect((yield* agent.now).partLooks?.some((l) => l.name === "Rail")).toBe(true);
    expect(
      yield* agent.refusal("cad_edit", { revision: trimmed.revision, steps: "delete part Rail" }),
    ).toContain("part id");
    expect((yield* agent.now).revision).toBe(trimmed.revision);
    yield* agent.call("cad_edit", { revision: trimmed.revision, steps: "delete part " + id });
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Pad"]);
  }),
);
live("direct deletion keeps the position warning when another edit immediately follows", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts();
    const original = agent.drafts.get(mine)!.workingFeatures[0]!;
    agent.copies.afterAgentSaves(
      agent.copies
        .editAsUser(mine, [{ _tag: "update-feature", feature: { ...original, name: "Chassis B" } }])
        .pipe(Effect.asVoid),
    );
    const saved = yield* agent.call("cad_edit", { revision: 1, steps: "delete KTxB" });
    expect(saved.warning).toContain("draft changed again");
    expect(saved.warning).toMatch(/position.*size/i);
    expect(saved.changes[0]).toContain("KTxB");
  }),
);
live("direct deletion refuses inseparable siblings", () =>
  Effect.gen(function* () {
    const agent = yield* importedParts(true);
    expect(yield* agent.refusal("cad_edit", { revision: 1, steps: "delete KTxB" })).toMatch(
      /distinguish|separate/i,
    );
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);
live("direct deletion uses a single creator and leaves feature names to feature deletion", () =>
  Effect.gen(function* () {
    const agent = yield* emptyPart();
    const added = yield* agent.call("cad_edit", {
      revision: agent.revision,
      edits: adding(...blocks("rail", "Rail", [0]), ...blocks("lid", "Top lid", [0.2])),
    });
    const id = agent.drawnParts().find((p) => p.name === "Rail")!.partId;
    const saved = yield* agent.call("cad_edit", {
      revision: added.revision,
      steps: "delete " + id,
    });
    const pick = JSON.stringify((yield* agent.now).workingFeatures.at(-1)!.parameters);
    expect(pick).toMatch(/qCreatedBy.*rail/);
    expect(pick).toContain("qClosestTo");
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Top lid"]);
    yield* agent.call("cad_edit", { revision: saved.revision, steps: "delete Top lid" });
    expect((yield* agent.now).workingFeatures.some((f) => f.featureId === "lid")).toBe(false);
  }),
);

live("deletes one body from a feature that makes several bodies", () =>
  Effect.gen(function* () {
    const agent = yield* emptyPart();
    const first = yield* agent.call("cad_edit", {
      revision: agent.revision,
      edits: adding(...blocks("lugs", "Corner modules", [0, 0.1])),
    });
    expect((yield* agent.call("cad_check")).parts).toHaveLength(2);

    const second = yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: [
        {
          action: "add",
          feature: {
            featureId: "remove-lug",
            featureType: "deleteBodies",
            name: "Delete one lug",
            parameters: [
              query(
                "entities",
                'query=qClosestTo(qCreatedBy(makeId("lugs"), EntityType.BODY), vector(130, 20, 3) * millimeter);',
              ),
            ],
          },
        },
      ],
    });
    expect(second.rebuilt.join(" ")).toContain("Removed:");
    const checked = yield* agent.call("cad_check");
    expect(checked.parts).toHaveLength(1);
    expect(checked.parts[0]).toContain("from 0, 0, 0");
  }),
);

live("V1 draws a part and names it in one call, and one undo takes back both", () =>
  Effect.gen(function* () {
    const { call, mirror, revision, now } = yield* emptyPart();
    const history = mirror.readHistory({ threadId: mine });
    const [start] = yield* history;
    const edits = [
      ...adding(...blocks("rail", "Rail", [0]), ...blocks("lid", "Lid", [0.1])),
      naming("rail", "Side rail", { color: "#336699" }),
      naming("lid", "Lid plate"),
    ];
    const saved = yield* call("cad_edit", { revision, edits });
    expect(saved.notNamed).toBeUndefined();
    expect(saved.changes.slice(0, 2)).toEqual([
      'Part 1 of "Rail" (rail): "Side rail", #336699',
      'Part 1 of "Lid" (lid): "Lid plate"',
    ]);
    expect(saved.revision).toBe((yield* now).revision);
    expect(unsized((yield* call("cad_check")).parts).toSorted()).toEqual([
      '"Lid plate"; part 1 of feature lid',
      '"Side rail"; part 1 of feature rail; #336699',
    ]);
    // One version for all of it, whose undo leads to the empty part.
    const versions = yield* history;
    expect(versions.map((one) => one.revision)).toEqual([saved.revision, start!.revision]);
    expect(versions[0]).toMatchObject({ undoTo: start!.revision, redoTo: null, author: "agent" });
    const undone = yield* mirror.updateDraft(
      {
        threadId: mine,
        revision: saved.revision,
        operations: (yield* now).workingFeatures.map(({ featureId }) => ({
          _tag: "delete-feature",
          featureId,
        })),
        partLooks: [],
      },
      "user",
    );
    expect((yield* history)[0]).toMatchObject({
      revision: undone.revision,
      undoTo: null,
      redoTo: saved.revision,
    });
  }),
);

it.effect.each<{
  readonly title: string;
  readonly features: ReadonlyArray<object>;
  readonly name: ReturnType<typeof naming>;
  readonly why: RegExp;
  readonly parts: ReadonlyArray<string>;
  readonly hasStray?: true;
}>([
  {
    title: "its feature makes two",
    features: blocks("rail", "Rail", [0, 0.1]),
    name: naming("rail", "Side rail"),
    why: /makes 2 parts\. .* featureId rail and number 1 to 2/,
    parts: ["part 1 of feature rail", "part 2 of feature rail"],
  },
  {
    title: "it asks for a number that nobody has seen yet",
    features: blocks("rail", "Rail", [0]),
    name: naming("rail", "Side rail", { number: 2 }),
    why: /before you have seen their numbers/,
    parts: ["part 1 of feature rail"],
  },
  {
    title: "its feature joins another part",
    features: [...blocks("rail", "Rail", [0]), ...blocks("lid", "Lid", [0.03], "ADD")],
    name: naming("lid", "Lid plate"),
    why: /belongs to the earliest feature/,
    parts: ["part 1 of feature rail"],
  },
  {
    title: "a later feature was not built",
    features: [...blocks("rail", "Rail", [0]), unbuilt("special")],
    name: naming("rail", "Side rail"),
    why: /did not build the shape to its end/,
    parts: ["part 1 of feature rail"],
  },
  {
    title: "nobody knows which feature made one of the parts",
    features: blocks("rail", "Rail", [0]),
    name: naming("rail", "Side rail"),
    why: /before you have seen their numbers/,
    parts: ["part 1 of feature rail", "nobody knows which feature made it"],
    hasStray: true,
  },
])("V2 saves the shape and does not guess the part when $title", (one) =>
  inScope(
    Effect.gen(function* () {
      const { call, addStray, revision, now } = yield* emptyPart();
      if (one.hasStray) addStray();
      const edits = [...adding(...one.features), one.name];
      const saved = yield* call("cad_edit", { revision, edits });
      expect(saved.notNamed).toEqual([expect.stringMatching(one.why)]);
      expect(saved.notNamed?.[0]).toContain(`"${one.name.name}"`);
      expect(saved.parts).toHaveLength(one.parts.length);
      for (const part of one.parts) expect(saved.parts.join("\n")).toContain(part);
      const draft = yield* now;
      expect(draft.workingFeatures).toHaveLength(one.features.length);
      expect(draft.partLooks).toBeUndefined();
      expect(saved.revision).toBe(draft.revision);
    }),
  ),
);

live("V3 names the parts it can, and says which it cannot", () =>
  Effect.gen(function* () {
    const { call, revision } = yield* emptyPart();
    const edits = [
      ...adding(...blocks("rail", "Rail", [0]), ...blocks("feet", "Feet", [0.1, 0.2])),
      naming("rail", "Side rail"),
      naming("feet", "Foot"),
    ];
    const saved = yield* call("cad_edit", { revision, edits });
    expect(saved.notNamed).toEqual([expect.stringContaining('feature feet: "Foot"')]);
    expect(unsized(saved.parts)).toContain('"Side rail"; part 1 of feature rail');
    expect(saved.changes[0]).toContain('"Side rail"');
  }),
);

live("V4 keeps the features when a name for a part that was there cannot be set", () =>
  Effect.gen(function* () {
    const { call, refusal, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    yield* call("cad_check");
    const more = adding(...blocks("lid", "Lid", [0.1]));
    const edits = [...more, naming("gone", "Nothing"), naming("rail", "Side rail")];
    const saved = yield* call("cad_edit", { revision: first.revision, edits });
    expect(saved.notNamed).toEqual([expect.stringContaining("no feature gone")]);
    expect((yield* now).partLooks).toMatchObject([{ madeBy: "rail", name: "Side rail" }]);
    const remove = { action: "delete", featureId: "rail" };
    const { notNamed } = yield* call("cad_edit", {
      revision: saved.revision,
      edits: [remove, { action: "delete", featureId: "railSketch" }, naming("rail", "Again")],
    });
    expect(notNamed).toEqual([expect.stringContaining("deleted in the same call")]);
    // Alone, a name that goes nowhere is a refused edit.
    const { revision: last } = yield* now;
    expect(
      yield* refusal("cad_edit", { revision: last, edits: [naming("gone", "Nothing")] }),
    ).toContain("Nothing was saved.");
    expect((yield* now).revision).toBe(last);
  }),
);

live("V5 drops the names when the user edits before the shape is there", () =>
  Effect.gen(function* () {
    const { call, copies, revision, now } = yield* emptyPart();
    const variable = bracket.features.find(({ featureId }) => featureId === ids.thickness)!;
    const theirs = { ...variable, featureId: "theirs" } as unknown as OnshapeFeature;
    copies.afterAgentSaves(
      copies
        .editAsUser(mine, [{ _tag: "add-feature", feature: theirs, afterFeatureId: null }])
        .pipe(Effect.asVoid),
    );
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const saved = yield* call("cad_edit", { revision, edits });
    expect(saved.notNamed).toEqual([expect.stringContaining("The draft changed right after")]);
    expect(saved.warning).toContain("the draft changed again right after");
    const draft = yield* now;
    expect(draft.workingFeatures).toHaveLength(3);
    expect(draft.partLooks).toBeUndefined();
  }),
);

live("V6 answers in time when the shape never comes, and the features are saved once", () =>
  Effect.gen(function* () {
    const { call, holdRebuild, revision, now } = yield* emptyPart();
    holdRebuild();
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const saved = yield* Effect.raceFirst(
      call("cad_edit", { revision, edits }),
      TestClock.adjust("250 millis").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("20 millis"))),
        Effect.forever,
      ),
    );
    expect(yield* Clock.currentTimeMillis).toBeLessThan(50_000);
    expect(saved.notNamed).toEqual([expect.stringContaining("was not built yet")]);
    expect(saved.revision).toBe((yield* now).revision);
    expect((yield* now).workingFeatures).toHaveLength(2);
  }),
);

/** Lets time pass for as long as `effect` takes, and gives how long that was. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis;
    const result = yield* Effect.raceFirst(
      effect,
      TestClock.adjust("250 millis").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("20 millis"))),
        Effect.forever,
      ),
    );
    return [result, (yield* Clock.currentTimeMillis) - from] as const;
  });

/**
 * Holds the agent's next saves up, one after another, once they are on disk. Each `began` is done when that one
 * is. The clock stands still in between, because the real engine builds meanwhile.
 */
const holdSaves = Effect.fn("holdSaves")(function* (
  copies: Effect.Success<ReturnType<typeof importParts>>,
  ...holds: ReadonlyArray<Effect.Effect<void>>
) {
  const saves = yield* Effect.forEach(holds, (hold) =>
    Effect.map(Deferred.make<void>(), (began) => ({ hold, began })),
  );
  const left = [...saves];
  copies.afterAgentSaves(
    Effect.suspend(() => {
      const next = left.shift();
      return next === undefined
        ? Effect.void
        : Effect.andThen(Deferred.succeed(next.began, undefined), next.hold);
    }),
  );
  return saves.map(({ began }) => Deferred.await(began));
});

live("V9 tells of a name that is set, also when saving it takes long", () =>
  Effect.gen(function* () {
    const { call, copies, revision, now } = yield* emptyPart();
    const [, isNaming] = yield* holdSaves(copies, Effect.void, Effect.sleep("40 seconds"));
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const editing = yield* Effect.forkChild(call("cad_edit", { revision, edits }));
    yield* isNaming!;
    yield* TestClock.adjust("40 seconds");
    const saved = yield* Fiber.join(editing);
    expect(saved.notNamed).toBeUndefined();
    expect(saved.revision).toBe((yield* now).revision);
    expect((yield* now).partLooks).toMatchObject([{ name: "Side rail" }]);
  }),
);

live("V14 answers in time when the disk hangs, and does not say more than it knows", () =>
  Effect.gen(function* () {
    const { call, refusal, copies, revision, now } = yield* emptyPart();
    const [isDrawing, isNaming, isAdding] = yield* holdSaves(
      copies,
      Effect.sleep("12 seconds"),
      Effect.sleep("49 seconds"),
      Effect.sleep("70 seconds"),
    );
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const editing = yield* Effect.forkChild(call("cad_edit", { revision, edits }));
    yield* isDrawing!;
    yield* TestClock.adjust("12 seconds");
    yield* isNaming!;
    // 50 seconds after its start, and before the disk is done.
    yield* TestClock.adjust("38 seconds");
    const saved = yield* Fiber.join(editing);
    expect(saved.warning).toContain("nobody knows yet whether they are set");
    expect(saved.notNamed).toBeUndefined();
    expect(saved.revision).toBe(revision + 1);

    yield* TestClock.adjust("20 seconds");
    const more = { revision: (yield* now).revision, edits: adding(...blocks("lid", "Lid", [0.1])) };
    const refusing = yield* Effect.forkChild(refusal("cad_edit", more));
    yield* isAdding!;
    yield* TestClock.adjust("50 seconds");
    expect(yield* Fiber.join(refusing)).toContain("nobody knows yet whether this edit is saved");
  }),
);

live("V16 answers in time when the draft cannot be read, before and after the edit is saved", () =>
  Effect.gen(function* () {
    const { request, copies, revision } = yield* emptyPart();
    // Without looking at the draft after each call, as `call` does.
    const editing = (from: number, id: string) =>
      timed(
        request("tools/call", {
          name: "cad_edit",
          arguments: { revision: from, edits: adding(...blocks(id, id, [0])) },
        }),
      );
    copies.afterAgentSaves(Effect.sync(() => copies.beforeReads(Effect.sleep("70 seconds"))));
    const [saved, after] = yield* editing(revision, "rail");
    expect(after).toBeLessThan(56_000);
    // Nobody else has edited it.
    expect(JSON.stringify(saved)).toContain("the draft could not be read again");
    const [refused, before] = yield* editing(revision + 1, "lid");
    expect(before).toBeLessThan(56_000);
    expect(JSON.stringify(refused)).toContain("Nothing was saved. Try again.");
  }),
);

live("V18 saves nothing when getting ready takes too long, and a read says that it is early", () =>
  Effect.gen(function* () {
    const { call, refusal, copies, stands, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    yield* call("cad_check");
    copies.beforeReads(Effect.sleep("20 seconds"));
    // The edit asks twice. The read asks after it, and answers while the edit still runs.
    const isAsked = yield* Deferred.make<void>();
    let asked = 0;
    stands(
      Deferred.succeed(isAsked, undefined).pipe(
        Effect.andThen(
          Effect.suspend(() => ((asked += 1) > 2 ? Effect.void : Effect.sleep("14 seconds"))),
        ),
        Effect.as(null),
      ),
    );
    const edits = [...adding(...blocks("lid", "Lid", [0.1])), naming("rail", "Side rail")];
    const editing = yield* Effect.forkChild(
      refusal("cad_edit", { revision: first.revision, edits }),
    );
    yield* Deferred.await(isAsked);
    const reading = yield* Effect.forkChild(call("cad_read"));
    const [why, took] = yield* timed(Fiber.join(editing));
    // The test kit looks at both drafts once more after a call.
    expect(took).toBeLessThan(56_000 + 40_000);
    expect(why).toContain("Nothing was saved. Try again.");
    const [read] = yield* timed(Fiber.join(reading));
    expect(read.revision).toBe(first.revision);
    expect(read.warning).toContain("An edit of yours is still running");
    copies.beforeReads(Effect.void);
    expect((yield* now).workingFeatures).toHaveLength(2);
  }),
);

live("V21 gives a call with names alone the time it needs", () =>
  Effect.gen(function* () {
    const { call, beforeBodies, stands, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    yield* call("cad_check");
    beforeBodies(Effect.sleep("15 seconds"));
    stands(Effect.as(Effect.sleep("14 seconds"), null));
    const edits = [naming("rail", "Side rail")];
    const [saved, took] = yield* timed(call("cad_edit", { revision: first.revision, edits }));
    expect(took).toBeLessThan(50_000);
    expect(saved.changes[0]).toContain('"Side rail"');
    expect((yield* now).partLooks).toMatchObject([{ name: "Side rail" }]);
  }),
);

live("V20 saves the features also when looking for a named part takes too long", () =>
  Effect.gen(function* () {
    const { call, beforeBodies, stands, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    yield* call("cad_check");
    beforeBodies(Effect.sleep("18 seconds"));
    stands(Effect.as(Effect.sleep("14 seconds"), null));
    const edits = [...adding(...blocks("lid", "Lid", [0.1])), naming("rail", "Side rail")];
    const [saved, took] = yield* timed(call("cad_edit", { revision: first.revision, edits }));
    expect(took).toBeLessThan(50_000);
    expect(saved.notNamed).toEqual([expect.stringContaining('feature rail: "Side rail"')]);
    expect((yield* now).workingFeatures).toHaveLength(4);
  }),
);

live("recolors a resized sibling without losing its name", () =>
  Effect.gen(function* () {
    const { call, refusal, revision, now } = yield* emptyPart();
    const built = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0, 0.1])),
    });
    const named = yield* call("cad_edit", {
      revision: built.revision,
      edits: [naming("rail", "Outer", { number: 2 })],
    });
    const thicker = yield* call("cad_edit", {
      revision: named.revision,
      edits: [update("rail", quantity("depth", "10 mm"))],
    });
    const checked = yield* call("cad_check");
    expect.soft(checked.parts).toHaveLength(2);
    expect.soft(unsized(checked.parts)).toContain('"Outer"; part 2 of feature rail');
    const tint = { action: "set_part", featureId: "rail", number: 2, color: "#ff0000" };
    const colored = yield* call("cad_edit", { revision: thicker.revision, edits: [tint] });
    expect((yield* now).partLooks).toMatchObject([
      { madeBy: "rail", nth: 1, name: "Outer", color: [255, 0, 0] },
    ]);
    expect(unsized((yield* call("cad_check")).parts)).toContain(
      '"Outer"; part 2 of feature rail; #ff0000',
    );
    // The saved middle is now outside the part. Don't silently erase
    // the name or give it to an unverified part just to save a color.
    const thin = yield* call("cad_edit", {
      revision: colored.revision,
      edits: [update("rail", quantity("depth", "2 mm"))],
    });
    expect(
      yield* refusal("cad_edit", {
        revision: thin.revision,
        edits: [{ ...tint, color: "#0000ff" }],
      }),
    ).toContain("saved name");
    expect((yield* now).partLooks).toMatchObject([{ name: "Outer", color: [255, 0, 0] }]);
  }),
);

live("V19 never says of one name that it is set and that it is not", () =>
  Effect.gen(function* () {
    const { call, revision } = yield* emptyPart();
    const name = naming("rail", "Old", { color: "#ff0000" });
    const first = yield* call("cad_edit", {
      revision,
      edits: [...adding(...blocks("rail", "Rail", [0])), name],
    });
    const entities = blocks("rail", "Rail", [0, -0.1]).flatMap((one) =>
      "entities" in one ? one.entities : [],
    );
    const two = yield* call("cad_edit", {
      revision: first.revision,
      edits: [{ action: "update", featureId: "railSketch", changes: { entities } }, name],
    });
    expect(two.notNamed).toEqual([expect.stringContaining('"Old", #ff0000')]);
    expect(two.changes.join("\n")).not.toContain('"Old"');
    expect(two.parts[0]).toContain('"Old", #ff0000 goes to none');
    // Part numbers follow position, independent of the order of bodies in the model file.
    expect(two.parts.slice(1).toSorted()).toEqual([
      '"Rail"; part 1 of feature rail; 60 x 40 x 6 mm along X, Y, Z, from -100, 0, 0',
      '"Rail"; part 2 of feature rail; 60 x 40 x 6 mm along X, Y, Z, from 0, 0, 0',
    ]);
    const checked = yield* call("cad_check");
    expect(checked.changes.join("\n")).not.toContain('"Old"');
    expect(checked.parts[0]).toContain('"Old", #ff0000 goes to none');
    // A call with names alone tells the same.
    const right = yield* call("cad_edit", {
      revision: two.revision,
      edits: [naming("rail", "Right", { number: 2 })],
    });
    expect(right.changes.join("\n")).toContain('"Right"');
    expect(right.changes.join("\n")).not.toContain('"Old"');
    // A shape without any part is known as well.
    const none = yield* call("cad_edit", {
      revision: right.revision,
      edits: [
        { action: "update", featureId: "rail", changes: { suppressed: true } },
        { ...name, number: 1 },
      ],
    });
    expect(none.notNamed).toEqual([expect.stringContaining('"Old", #ff0000')]);
    expect(none.changes.join("\n")).not.toContain('"Old"');
    const empty = yield* call("cad_check");
    expect(empty.parts).toEqual([]);
    expect([...none.changes, ...empty.changes].join("\n")).toContain(
      "names or colors for 2 parts that are not in a shape known here",
    );
    expect(empty.changes.join("\n")).not.toContain('"Old"');
  }),
);

live("V17 never gives the revision of somebody else's edit for its own", () =>
  Effect.gen(function* () {
    const { call, refusal, copies, revision, now } = yield* emptyPart();
    const undone = yield* Deferred.make<void>();
    const undoing = Effect.flatMap(now, ({ workingFeatures }) =>
      copies.editAsUser(
        mine,
        workingFeatures.map(({ featureId }) => ({ _tag: "delete-feature", featureId })),
      ),
    ).pipe(
      Effect.orDie,
      Effect.andThen(Deferred.succeed(undone, undefined)),
      Effect.andThen(Effect.sleep("70 seconds")),
    );
    const [, isNaming] = yield* holdSaves(copies, Effect.void, undoing);
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const editing = yield* Effect.forkChild(call("cad_edit", { revision, edits }));
    yield* isNaming!;
    yield* Deferred.await(undone);
    yield* TestClock.adjust("50 seconds");
    const saved = yield* Fiber.join(editing);
    expect(saved.warning).toContain("nobody knows yet whether they are set");
    expect(saved.revision).toBeLessThan((yield* now).revision);
    const more = { revision: saved.revision, edits: adding(...blocks("lid", "Lid", [1])) };
    expect(yield* refusal("cad_edit", more)).toContain("draft changed");
  }),
);

live("V15 a part drawn again under an old id does not get the old part's name", () =>
  Effect.gen(function* () {
    const { call, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: [
        ...adding(...blocks("rail", "Rail", [0])),
        naming("rail", "Old rail", { color: "#ff0000" }),
      ],
    });
    expect((yield* now).partLooks).toHaveLength(1);
    // It is around where the old one was.
    yield* call("cad_edit", {
      revision: first.revision,
      edits: [
        { action: "delete", featureId: "rail" },
        { action: "delete", featureId: "railSketch" },
        ...adding(...blocks("rail", "Rail", [0.02])),
      ],
    });
    expect((yield* now).partLooks).toBeUndefined();
    expect(unsized((yield* call("cad_check")).parts)).toEqual(['"Rail"; part 1 of feature rail']);
  }),
);

live("V10 does not take a new feature for the one whose id it has", () =>
  Effect.gen(function* () {
    const { call, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    yield* call("cad_check");
    const saved = yield* call("cad_edit", {
      revision: first.revision,
      edits: [
        naming("rail", "Old rail"),
        { action: "delete", featureId: "rail" },
        { action: "delete", featureId: "railSketch" },
        ...adding(...blocks("rail", "Rail", [1])),
      ],
    });
    expect(saved.notNamed).toEqual([expect.stringContaining("drawn again in the same call")]);
    expect((yield* now).partLooks).toBeUndefined();
    expect(unsized((yield* call("cad_check")).parts)).toEqual(['"Rail"; part 1 of feature rail']);
  }),
);

live("V11 names a part that was there only if it is still there after the edit", () =>
  Effect.gen(function* () {
    const { call, refusal, revision, now } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0, 0.1]), ...blocks("lid", "Lid", [0.3])),
    });
    yield* call("cad_check");
    // Without a number, it could be either of the two.
    const either = { revision: first.revision, edits: [naming("rail", "Rail A")] };
    expect(yield* refusal("cad_edit", either)).toContain("makes 2 parts. Say which number.");
    const gone = yield* call("cad_edit", {
      revision: first.revision,
      edits: [
        { action: "update", featureId: "rail", changes: { suppressed: true } },
        naming("rail", "Changed name", { number: 1 }),
        naming("lid", "Cover"),
      ],
    });
    expect(gone.notNamed).toEqual([expect.stringContaining("Number 1 of feature rail is gone")]);
    expect(unsized(gone.parts)).toEqual(['"Cover"; part 1 of feature lid']);
    expect((yield* now).partLooks).toMatchObject([{ madeBy: "lid", name: "Cover" }]);
  }),
);

live("V12 keeps the features when a name, a color or a number cannot be one", () =>
  Effect.gen(function* () {
    const { call, revision, now } = yield* emptyPart();
    const edits = [
      ...adding(...blocks("rail", "Rail", [0]), ...blocks("lid", "Lid", [0.1])),
      naming("rail", "x".repeat(257)),
      { action: "set_part", featureId: "rail", color: "blue" },
      naming("lid", "Lid plate", { number: 1.5 }),
    ];
    const saved = yield* call("cad_edit", { revision, edits });
    expect(saved.notNamed).toEqual([
      expect.stringContaining("1 to 256 characters"),
      expect.stringContaining("written like #6b7075"),
      expect.stringContaining("a whole one"),
    ]);
    expect((yield* now).workingFeatures).toHaveLength(4);
  }),
);

live(
  "V13 ends every call within a minute, however many there are and however slow the robot is",
  () =>
    Effect.gen(function* () {
      const { call, refusal, holdRebuild, stands, revision } = yield* emptyPart();
      stands(Effect.as(Effect.sleep("14 seconds"), null));
      const nowhere = { revision, edits: [naming("gone", "Nothing")] };
      const five = Array.from({ length: 5 }, () => refusal("cad_edit", nowhere));
      const [, together] = yield* timed(Effect.all(five, { concurrency: "unbounded" }));
      expect(together).toBeLessThan(30_000);
      holdRebuild();
      const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
      // The clock stands still until the edit has begun, so that the others know of it.
      const isAsked = yield* Deferred.make<void>();
      stands(
        Deferred.succeed(isAsked, undefined).pipe(
          Effect.andThen(Effect.sleep("14 seconds")),
          Effect.as(null),
        ),
      );
      const editing = yield* Effect.forkChild(call("cad_edit", { revision, edits }));
      yield* Deferred.await(isAsked);
      const [[saved, read, checked], all] = yield* timed(
        Effect.all([Fiber.join(editing), call("cad_read"), call("cad_check")], {
          concurrency: "unbounded",
        }),
      );
      expect(all).toBeLessThan(60_000);
      expect(read.revision).toBe(saved.revision);
      expect(checked.revision).toBe(revision);
      expect(checked.notChecked?.[0]).toContain("edit");
    }),
);

live("V7 a check and a read in the same moment as the edit are of the draft after it", () =>
  Effect.gen(function* () {
    const { call, slowCaller, revision } = yield* emptyPart();
    // Who edits is looked up first, and a read does not wait for that.
    slowCaller();
    const edits = [...adding(...blocks("rail", "Rail", [0])), naming("rail", "Side rail")];
    const [saved, checked, read] = yield* Effect.all(
      [call("cad_edit", { revision, edits }), call("cad_check"), call("cad_read")],
      { concurrency: "unbounded" },
    );
    expect(checked.revision).toBe(saved.revision);
    expect(unsized(checked.parts)).toEqual(['"Side rail"; part 1 of feature rail']);
    expect(read.revision).toBe(saved.revision);
  }),
);

/** The next one who asks how the part stands to the robot has to wait for `answer`. */
const holdNext = Effect.fn("holdNext")(function* (stands: (next: Effect.Effect<null>) => void) {
  const [isAsked, answer] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
  stands(
    Deferred.succeed(isAsked, undefined).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.as(null),
    ),
  );
  return { isAsked: Deferred.await(isAsked), answer: Deferred.succeed(answer, undefined) };
});

live("a read and a check that began a moment before the edit are of the draft after it", () =>
  Effect.gen(function* () {
    const { call, stands, looksForEdits, revision } = yield* emptyPart();
    const edits = [
      adding(...blocks("rail", "Rail", [0])),
      [update("rail", quantity("depth", "8 mm"))],
    ];
    for (const [at, name] of ["cad_read", "cad_check"].entries()) {
      const look = yield* holdNext(stands);
      const looking = yield* Effect.forkChild(call(name));
      yield* look.isAsked;
      const edit = yield* holdNext(stands);
      const editing = yield* Effect.forkChild(
        call("cad_edit", { revision: revision + at, edits: edits[at] }),
      );
      yield* edit.isAsked;
      yield* Queue.clear(looksForEdits);
      yield* look.answer;
      // It either ends now, too early, or looks for edits once more.
      yield* Effect.raceFirst(Fiber.await(looking), Queue.take(looksForEdits));
      yield* edit.answer;
      const saved = yield* Fiber.join(editing);
      expect((yield* Fiber.join(looking)).revision).toBe(saved.revision);
    }
  }),
);

live("a read waits also for an edit that begins while it waits for another", () =>
  Effect.gen(function* () {
    const { call, refusal, stands, looksForEdits, revision } = yield* emptyPart();
    const edits = adding(...blocks("rail", "Rail", [0]));
    const look = yield* holdNext(stands);
    const reading = yield* Effect.forkChild(call("cad_read"));
    yield* look.isAsked;
    const first = yield* holdNext(stands);
    const failing = yield* Effect.forkChild(refusal("cad_edit", { revision: revision + 7, edits }));
    yield* first.isAsked;
    yield* Queue.clear(looksForEdits);
    yield* look.answer;
    yield* Queue.take(looksForEdits);
    const second = yield* holdNext(stands);
    const editing = yield* Effect.forkChild(call("cad_edit", { revision, edits }));
    yield* second.isAsked;
    yield* first.answer;
    yield* Fiber.join(failing);
    yield* second.answer;
    const saved = yield* Fiber.join(editing);
    const read = yield* Fiber.join(reading);
    expect(read.revision).toBe(saved.revision);
    expect(read.warning).toBeUndefined();
  }),
);

// An edit answers what came of it. Ways to fail: a saved edit looks like a failed one because the rebuild is slow,
// hangs or has a defect of Weaver's own, an older shape passes for the new one, a name is said to be set and not
// to be, or a size is wrong.
const pendingFeatureReply = [
  "Saved in the draft. The picture follows.",
  "Call cad_check once before answering. If the drawing is still pending, describe only the saved edits.",
];

live("an edit answers how its rebuild went, and what came out and how large", () =>
  Effect.gen(function* () {
    const { call, beforeBodies, holdRebuild, loseShape, revision } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [-0.2])),
    });
    expect(first.rebuilt[0]).toBe("The whole draft was rebuilt on this computer.");
    expect(first.parts).toEqual([
      expect.stringMatching(
        /; part 1 of feature rail; 60 x 40 x 6 mm along X, Y, Z, from -200, 0, 0$/,
      ),
    ]);
    // What cannot be built is said right here, without another call.
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: adding(unbuilt("special")),
    });
    expect(second.rebuilt[0]).toContain('"Special" (special)');
    const many = yield* call("cad_edit", {
      revision: second.revision,
      edits: [
        { action: "delete", featureId: "special" },
        ...adding(...blocks("feet", "Feet", [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8])),
      ],
    });
    expect(many.parts).toHaveLength(9);
    expect(many.parts.at(-1)).toBe("2 more parts.");
    expect((yield* call("cad_check")).parts).toHaveLength(10);
    // Nobody may take an empty list for a shape without parts.
    beforeBodies(Effect.sleep("20 seconds"));
    const [unseen] = yield* timed(
      call("cad_edit", {
        revision: many.revision,
        edits: adding(...blocks("cap", "Cap", [0.9])),
      }),
    );
    expect(unseen.parts).toEqual([]);
    expect(unseen.rebuilt[0]).toContain("Which parts came out could not be seen now.");
    beforeBodies(Effect.void);
    loseShape(true);
    const lost = yield* call("cad_edit", {
      revision: unseen.revision,
      edits: adding(...blocks("pad", "Pad", [0.95])),
    });
    expect(lost.rebuilt[0]).toContain("Which parts came out could not be seen now.");
    loseShape(false);
    holdRebuild();
    const [slow, took] = yield* timed(
      call("cad_edit", {
        revision: lost.revision,
        edits: adding(...blocks("lid", "Lid", [1.1])),
      }),
    );
    expect(slow.rebuilt).toEqual(pendingFeatureReply);
    expect(slow.parts).toEqual([]);
    expect(took).toBeLessThan(50_000);
  }),
);

live("a saved edit never looks failed when looking at what came of it breaks or hangs", () =>
  Effect.gen(function* () {
    const { call, beforeBodies, holdStart, revision, now } = yield* emptyPart();
    beforeBodies(Effect.die("broken"));
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    expect(first.warning).toContain("Saved, but");
    expect(first.revision).toBe((yield* now).revision);
    // Also when it breaks while a part is named.
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [...adding(...blocks("lid", "Lid", [0.1])), naming("lid", "Cover")],
    });
    expect(second.warning).toContain("Saved, but");
    expect((yield* now).workingFeatures).toHaveLength(4);
    // And when it breaks right after, the answer has the revision that the name made.
    let looked = 0;
    beforeBodies(Effect.suspend(() => (looked++ === 0 ? Effect.void : Effect.die("broken"))));
    const named = yield* call("cad_edit", {
      revision: second.revision,
      edits: [...adding(...blocks("bar", "Bar", [0.3])), naming("bar", "Top bar")],
    });
    expect(named.warning).toContain("Saved, but");
    expect(named.revision).toBe((yield* now).revision);
    expect((yield* now).partLooks).toMatchObject([{ name: "Top bar" }]);
    beforeBodies(Effect.void);
    // A disk that hangs where a rebuild cannot be interrupted.
    holdStart(Effect.sleep("3 minutes"));
    const [third, took] = yield* timed(
      call("cad_edit", {
        revision: named.revision,
        edits: adding(...blocks("foot", "Foot", [0.2])),
      }),
    );
    expect(third.rebuilt).toEqual(pendingFeatureReply);
    expect(took).toBeLessThan(56_000);
  }),
);

live("never gives the sizes of an older shape for those of the edit", () =>
  Effect.gen(function* () {
    const { call, syncShape, revision } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    syncShape();
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [{ action: "delete", featureId: "rail" }, ...adding(unbuilt("special"))],
    });
    expect(second.rebuilt[0]).toContain('"Special" (special)');
    expect(second.parts).toEqual([]);
    expect((yield* call("cad_check")).parts).toEqual([]);
  }),
);

// A stopped rebuild can leave both a synced file and a different local drawing.
// The latter may keep a doubtful part, or go away before the check reads it.
live("cad_check measures the partial drawing and identifies retained parts", () =>
  Effect.gen(function* () {
    const agent = yield* emptyPart();
    const first = yield* agent.call("cad_edit", {
      revision: agent.revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    agent.syncShape();
    yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: adding(...blocks("lid", "Lid", [0.2])),
    });
    const rail = agent.drawnParts().find(({ name }) => name === "Rail")!;
    expect(rail).toBeDefined();
    agent.picture((result) => ({
      ...result,
      modelId: null,
      stop: { reason: "not-supported", featureId: null, message: "Incomplete" },
      partly: {
        modelId: result.modelId!,
        made: [],
        features: [],
        leftOut: [],
        doubtful: [{ partId: rail.partId, name: rail.name }],
      },
    }));
    const { parts } = yield* agent.call("cad_check");
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/"Rail".*may still show the synced shape.*60 x 40 x 6 mm/);
    expect(parts[1]).toMatch(/"Lid".*60 x 40 x 6 mm along X, Y, Z, from 200, 0, 0/);
    expect(parts[1]).not.toContain("synced");
    agent.loseShape(true);
    expect((yield* agent.call("cad_check")).parts).toEqual([]);
  }),
);

live("names a part of Onshape's shape without calling that what came of the edit", () =>
  Effect.gen(function* () {
    const { call, syncShape, fillDisk, revision } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    syncShape();
    const suppress = (suppressed: boolean) => ({
      action: "update",
      featureId: "railSketch",
      changes: { suppressed },
    });
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [suppress(true)],
    });
    expect(second.parts).toEqual([]);
    const named = yield* call("cad_edit", {
      revision: second.revision,
      edits: [naming("rail", "Side rail")],
    });
    expect(named.changes[0]).toContain('"Side rail"');
    expect(named.parts).toEqual([]);
    // The sizes are of the rebuild that the check tells of, also when another one fails right after.
    yield* call("cad_edit", {
      revision: named.revision,
      edits: [suppress(false), ...adding(...blocks("lid", "Lid", [0.1]))],
    });
    fillDisk();
    expect((yield* call("cad_check")).parts.toSorted()).toEqual([
      expect.stringMatching(/^"Lid"; .* lid; 60 x 40 x 6 mm along X, Y, Z, from 100, 0, 0$/),
      expect.stringMatching(/^"Side rail"; .* rail; 60 x 40 x 6 mm along X, Y, Z, from 0, 0, 0$/),
    ]);
  }),
);

live("says that a name is not set when only another part has it", () =>
  Effect.gen(function* () {
    const { call, revision } = yield* emptyPart();
    const at = (...places: ReadonlyArray<number>) => ({
      action: "update",
      featureId: "railSketch",
      changes: {
        entities: blocks("rail", "Rail", places).flatMap((one) =>
          "entities" in one ? one.entities : [],
        ),
      },
    });
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0, 0.2])),
    });
    const name = naming("rail", "Left", { number: 1 });
    const second = yield* call("cad_edit", { revision: first.revision, edits: [name] });
    // The named one goes to the other side, so the other one is number 1 now.
    const third = yield* call("cad_edit", { revision: second.revision, edits: [at(0.4, 0.2)] });
    const fourth = yield* call("cad_edit", {
      revision: third.revision,
      edits: [at(0, 0.2), name],
    });
    expect(fourth.parts.join("\n")).toContain('"Left"; part 1 of feature rail');
    expect(fourth.notNamed).toEqual([expect.stringContaining('"Left"')]);
  }),
);

live("refuses a name alone while there is no shape, and does not take back one that is set", () =>
  Effect.gen(function* () {
    const { call, refusal, revision } = yield* emptyPart();
    const first = yield* call("cad_edit", { revision, edits: adding(unbuilt("special")) });
    expect(
      yield* refusal("cad_edit", {
        revision: first.revision,
        edits: [naming("special", "Cover")],
      }),
    ).toContain("no shape of the draft now");
    const name = naming("rail", "Side rail", { color: "#336699" });
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [
        { action: "delete", featureId: "special" },
        ...adding(...blocks("rail", "Rail", [0])),
        name,
      ],
    });
    expect(second.notNamed).toBeUndefined();
    // Not built to its end, so no name can be set, but this one is there.
    const third = yield* call("cad_edit", {
      revision: second.revision,
      edits: [...adding(unbuilt("special")), name],
    });
    expect(unsized(third.parts)).toEqual(['"Side rail"; part 1 of feature rail; #336699']);
    expect(third.notNamed).toBeUndefined();
    const fourth = yield* call("cad_edit", {
      revision: third.revision,
      edits: [...adding(unbuilt("other")), naming("rail", "Top rail")],
    });
    expect(fourth.notNamed).toEqual([expect.stringContaining('"Top rail"')]);
  }),
);

live("V8 says which new sketches a person can hardly change by hand", () =>
  Effect.gen(function* () {
    const { call, revision } = yield* emptyPart();
    const [loose, rail] = blocks("rail", "Rail", [0]);
    const undimensioned = {
      ...plateSketch,
      featureId: "square",
      name: "Square",
      constraints: [
        {
          btType: "BTMSketchConstraint-2",
          entityId: "flat",
          constraintType: "HORIZONTAL",
          parameters: [
            { btType: "BTMParameterString-149", parameterId: "localFirst", value: "bottom" },
          ],
        },
      ],
    };
    const first = yield* call("cad_edit", {
      revision,
      edits: adding(loose!, rail!, plateSketch, undimensioned),
    });
    expect(first.sketches).toBe(
      'Weaver added constraints that already hold as drawn to "Rail sketch" (railSketch: COINCIDENT, HORIZONTAL, VERTICAL). 2 of 3 new sketches are hard to change by hand: "Rail sketch" (railSketch) has no dimension, "Square" (square) has no dimension.',
    );
    // Only what this call draws counts: the rest may be the user's.
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [update("rail", quantity("depth", "8 mm"))],
    });
    expect(second.sketches).toBeUndefined();
    // What counts is the sketch as it is saved, not as it was first drawn in the same call.
    const bare = (featureId: string) => ({
      ...plateSketch,
      featureId,
      name: featureId,
      constraints: [],
    });
    const third = yield* call("cad_edit", {
      revision: second.revision,
      edits: [
        ...adding(bare("finished"), bare("gone")),
        {
          action: "update",
          featureId: "finished",
          changes: { constraints: plateSketch.constraints },
        },
        { action: "delete", featureId: "gone" },
      ],
    });
    expect(third.sketches).toBeUndefined();
    // What each of them has says enough about it, or nothing at all.
    const [flat] = undimensioned.constraints;
    const text = (parameterId: string, value: string) => ({
      btType: "BTMParameterString-149",
      parameterId,
      value,
    });
    const follows = (constraintType: string, which: string) => ({
      btType: "BTMSketchConstraint-2",
      entityId: `held.${which}`,
      constraintType,
      parameters: [
        text("localFirst", `bottom.${which}`),
        {
          btType: "BTMParameterQueryList-148",
          parameterId: "externalSecond",
          queries: [
            {
              btType: "BTMIndividualQuery-138",
              queryString: `query=qCreatedBy(makeId("rail"), EntityType.EDGE);`,
            },
          ],
        },
      ],
    });
    const point = { btType: "BTMSketchPoint-158", entityId: "point", x: 0, y: 0 };
    const flatWith = (more: object) => ({ ...flat, parameters: [...flat!.parameters, more] });
    const fourth = yield* call("cad_edit", {
      revision: third.revision,
      edits: adding(
        { ...bare("projected"), constraints: [follows("PROJECTED", "start")] },
        {
          ...bare("between"),
          constraints: [follows("COINCIDENT", "start"), follows("COINCIDENT", "end")],
        },
        { ...bare("points"), entities: [point] },
        { ...bare("held points"), entities: [point], constraints: [flat] },
        // Nobody can build it, but it is saved, so the answer may not fail.
        { ...bare("odd"), entities: [{ ...point, btType: { toString: null } }] },
        { ...bare("placed"), constraints: [follows("COINCIDENT", "start")] },
        { ...bare("labelled"), constraints: [flatWith(quantity("labelDistance", "2 mm"))] },
        { ...bare("blank"), constraints: [flatWith(quantity("length", " "))] },
      ),
    });
    expect(fourth.sketches).toBe(
      '3 of 8 new sketches are hard to change by hand: "placed" (placed) has no dimension, "labelled" (labelled) has no dimension, "blank" (blank) has no dimension.',
    );
  }),
);

live("V22 holds a new sketch as it is in the end, and lets go when it is drawn differently", () =>
  Effect.gen(function* () {
    const { call, now, mirror, revision } = yield* emptyPart();
    const sketch = (featureId: string, up: number, constraints: ReadonlyArray<object> = []) => ({
      ...plateSketch,
      featureId,
      name: featureId,
      constraints,
      entities: [
        {
          btType: "BTMSketchCurveSegment-155",
          entityId: "a",
          startParam: 0,
          endParam: 0.01,
          geometry: {
            btType: "BTCurveGeometryLine-117",
            pntX: 0,
            pntY: 0,
            dirX: Math.cos(up),
            dirY: Math.sin(up),
          },
        },
      ],
    });
    const own = (constraintType: string) => ({
      btType: "BTMSketchConstraint-2",
      entityId: "mine",
      constraintType,
      parameters: [{ btType: "BTMParameterString-149", parameterId: "localFirst", value: "a" }],
    });
    const change = (featureId: string, changes: object) => ({
      action: "update",
      featureId,
      changes,
    });
    const kinds = Effect.map(now, ({ workingFeatures }) =>
      Object.fromEntries(
        workingFeatures.map(({ featureId, constraints }) => [
          featureId,
          (constraints as ReadonlyArray<{ entityId: string; constraintType: string }>).map(
            (one) => `${one.entityId} ${one.constraintType}`,
          ),
        ]),
      ),
    );
    const slanted = sketch("s", 0.5).entities;
    const first = yield* call("cad_edit", {
      revision,
      edits: [
        ...adding(
          sketch("renamed", 0),
          sketch("redrawn", 0),
          sketch("own", 0),
          sketch("again", 0),
          sketch("gone", 0),
        ),
        change("renamed", { name: "Renamed" }),
        change("redrawn", { entities: slanted }),
        change("own", { constraints: [own("HORIZONTAL")] }),
        { action: "delete", featureId: "gone" },
        { action: "delete", featureId: "again" },
        ...adding({ ...sketch("again", Math.PI / 2), name: "Again" }),
      ],
    });
    expect(yield* kinds).toEqual({
      renamed: ["heldByWeaver1 HORIZONTAL"],
      redrawn: [],
      own: ["mine HORIZONTAL"],
      again: ["heldByWeaver1 VERTICAL"],
    });
    expect(first.sketches).toContain(
      'Weaver added constraints that already hold as drawn to "Renamed" (renamed: HORIZONTAL), "Again" (again: VERTICAL). 4 of 4',
    );
    // One version for the drawing and what Weaver added to it, whose undo leads to the empty part.
    const versions = yield* mirror.readHistory({ threadId: mine });
    expect(versions.map((one) => one.revision)).toEqual([first.revision, revision]);
    expect(versions[0]).toMatchObject({ undoTo: revision });
    // In later calls a dimension leaves Weaver's constraint alone, and a slanted line takes only that away.
    const dimension = {
      ...own("LENGTH"),
      parameters: [...own("LENGTH").parameters, quantity("length", "10 mm")],
    };
    const second = yield* call("cad_edit", {
      revision: first.revision,
      edits: [change("renamed", { constraints: [dimension] })],
    });
    expect((yield* kinds).renamed).toEqual(["heldByWeaver1 HORIZONTAL", "mine LENGTH"]);
    const third = yield* call("cad_edit", {
      revision: second.revision,
      edits: [change("renamed", { entities: slanted }), change("own", { entities: slanted })],
    });
    expect(yield* kinds).toMatchObject({ renamed: ["mine LENGTH"], own: ["mine HORIZONTAL"] });
    expect(third.sketches).toBeUndefined();
    // However many and long the names are, those that are given are whole, and the rest is counted.
    const many = yield* call("cad_edit", {
      revision: third.revision,
      edits: adding(
        ...[1, 2, 3, 4, 5, 6, 7].map((at) => ({
          ...sketch(`mountingPlateProfile${at}`, 0),
          name: `Mounting plate profile ${at}${at === 1 ? " long".repeat(100) : ""}`,
        })),
      ),
    });
    expect(many.sketches).toMatch(
      /^Weaver added .*… ?"? \(mountingPlateProfile1: HORIZONTAL\), .* \(mountingPlateProfile4: HORIZONTAL\), and 3 more\. 7 of 7 .* has no dimension, and \d more\.$/,
    );
  }),
);

live("short steps draw a part that stays changeable, in one step to undo", () =>
  Effect.gen(function* () {
    const { call, refusal, mirror, revision, now } = yield* emptyPart();
    const versions = mirror.readHistory({ threadId: mine });
    const first = yield* call("cad_edit", {
      revision,
      steps: [
        "#width = 60",
        "sketch base on Top",
        "  rect r 0,0 #width x 40",
        "  circle hole #width - 10,20 d 8",
        'extrude plate base 6 "Base"',
        "sketch top on plate.top",
        "  rect b center #width / 2,20 20 x 20",
        "extrude boss top 12 add",
        "fillet round 3 plate.along",
        'name plate "Base plate" #336699',
      ].join("\n"),
    });
    expect(first.problems).toEqual([]);
    expect(first.notNamed).toBeUndefined();
    const checked = yield* call("cad_check");
    expect(checked.rebuilt[0]).toBe("The whole draft was rebuilt on this computer.");
    expect(checked.parts).toEqual([
      expect.stringMatching(/^"Base plate"; part 1 of feature plate; #336699/),
    ]);
    // Weaver defined the sketches, so nobody has to be told that they are loose.
    expect(first.sketches).toBeUndefined();
    expect((yield* versions).map((one) => one.revision)).toEqual([first.revision, revision]);

    // Both ways go on from there: a size and a new outline in steps, a feature as JSON inside of them.
    const second = yield* call("cad_edit", {
      revision: first.revision,
      steps: [
        "#width = 80",
        "set boss depth 5",
        "change base",
        "  circle hole 12,20 d 10",
        `raw ${JSON.stringify({ ...plateSketch, featureId: "extra", name: "Extra" })}`,
      ].join("\n"),
    });
    expect(second.changes.join("\n")).toContain('"#width" lengthValue=80 mm');
    const { workingFeatures } = yield* now;
    expect(workingFeatures.map(({ featureId }) => featureId)).toEqual([
      "var_width",
      "base",
      "plate",
      "top",
      "boss",
      "round",
      "extra",
    ]);
    expect((yield* call("cad_check")).rebuilt[0]).toContain("The whole draft was rebuilt");
    expect((yield* now).partLooks).toMatchObject([{ madeBy: "plate", name: "Base plate" }]);

    // Sizes alone are no names alone: the answer knows the parts of the new shape and what they are called.
    const third = yield* call("cad_edit", {
      revision: second.revision,
      steps: "set boss depth 9",
    });
    expect(third.changes[0]).toContain('"Base plate"');
    expect(third.parts).toEqual([expect.stringMatching(/^"Base plate"; .* 80 x 40 x 15 mm /)]);

    // A new variable goes ahead of the sketch that was there and now uses it.
    const fourth = yield* call("cad_edit", {
      revision: third.revision,
      steps: "#edge = 24\nchange top\n  rect b center #width / 2,20 #edge x #edge",
    });
    expect(fourth.problems).toEqual([]);
    expect(fourth.rebuilt[0]).toBe("The whole draft was rebuilt on this computer.");
    expect((yield* now).workingFeatures.slice(0, 3).map(({ featureId }) => featureId)).toEqual([
      "var_width",
      "var_edge",
      "base",
    ]);

    // One line that is not understood, and nothing of the call is saved.
    const nothing = { revision: fourth.revision, steps: "delete round\nsketch x on plate.side" };
    expect(yield* refusal("cad_edit", nothing)).toMatch(
      /^Step 2: there is no face plate\.side.* Nothing was saved\.$/,
    );
    const both = {
      revision: fourth.revision,
      steps: "delete round",
      edits: [{ action: "delete", featureId: "round" }],
    };
    expect(yield* refusal("cad_edit", both)).toContain("either steps or edits");
    expect((yield* now).revision).toBe(fourth.revision);
  }),
);

live("starts a new part where there is none, and never in the place of another", () =>
  Effect.gen(function* () {
    const agent = yield* connect(null);
    const asked = agent.copies.calls.length;
    expect(yield* agent.refusal("cad_read")).toContain("start it with cad_start");
    const { revision } = yield* agent.call("cad_start");
    const { mirror } = agent.copies;
    expect(yield* mirror.readDraft({ threadId: mine })).toMatchObject({
      manifest: null,
      revision,
      workingFeatures: [],
    });
    expect(yield* mirror.readHistory({ threadId: mine })).toMatchObject([{ author: "agent" }]);
    const { copy } = yield* mirror
      .status({ threadId: mine })
      .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    expect(copy).toMatchObject({ onshape: null, operationCount: 0 });

    const variable = bracket.features.find(({ featureId }) => featureId === ids.thickness);
    yield* agent.call("cad_edit", { revision, edits: [{ action: "add", feature: variable }] });
    const built = yield* mirror.readDraft({ threadId: mine });
    expect(yield* agent.refusal("cad_start")).toContain("already has a part");
    // Nor by saying which revision may go, as the user can.
    yield* agent.refusal("cad_start", { discardRevision: built.revision });
    expect(yield* mirror.readDraft({ threadId: mine })).toEqual(built);
    expect(agent.copies.calls).toHaveLength(asked);
  }),
);

live("does not let an agent take an import that came right after for the part it started", () =>
  Effect.gen(function* () {
    const agent = yield* connect(null);
    agent.copies.afterAgentStarts(agent.copies.importInto(mine, 0).pipe(Effect.orDie));
    const { revision } = yield* agent.call("cad_start");
    const variable = bracket.features.find(({ featureId }) => featureId === ids.thickness);
    const imported = yield* agent.copies.mirror.readDraft({ threadId: mine });
    expect(imported.manifest).not.toBeNull();
    const edits = [{ action: "add", feature: { ...variable, featureId: "own-thickness" } }];
    expect(yield* agent.refusal("cad_edit", { revision, edits })).toContain("draft changed");
    expect(yield* agent.copies.mirror.readDraft({ threadId: mine })).toEqual(imported);
  }),
);

live("does not start a part in the place of a Part Studio nobody has edited", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { mirror } = agent.copies;
    const imported = yield* mirror.readDraft({ threadId: mine });
    expect(yield* agent.refusal("cad_start")).toContain("already has a part");
    expect(yield* mirror.readDraft({ threadId: mine })).toEqual(imported);
  }),
);

/** The tools that an agent need not look up first. */
const loaded = (agent: Effect.Success<ReturnType<typeof connect>>) =>
  Effect.map(agent.request("tools/list", {}), (listed) => {
    const { tools } = (listed as { result: { tools: ReadonlyArray<Record<string, unknown>> } })
      .result;
    expect(tools).toHaveLength(5);
    for (const one of tools)
      expect(one).toMatchObject({ description: expect.any(String), inputSchema: {} });
    return tools
      .flatMap(({ name, _meta }) =>
        (_meta as Record<string, unknown> | undefined)?.["anthropic/alwaysLoad"] === true
          ? [name]
          : [],
      )
      .toSorted();
  });
// Ways to fail: a thread without CAD pays for the long descriptions, the wrong tools are loaded, or the list does not
// come at all because the draft cannot be read.
live("loads the tools for a part from the start, and never waits long for the draft", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    expect(yield* loaded(agent)).toEqual(["cad_check", "cad_edit", "cad_read"]);
    agent.copies.beforeReads(Effect.sleep("1 minute"));
    const [none, took] = yield* timed(loaded(agent));
    expect(none).toEqual([]);
    expect(took).toBeLessThan(5_000);
  }),
);

live("loads no CAD tools in a thread without a part, and from then on once it has one", () =>
  Effect.gen(function* () {
    const agent = yield* connect(null);
    expect(yield* loaded(agent)).toEqual([]);
    yield* agent.call("cad_start");
    expect(yield* loaded(agent)).toHaveLength(3);
  }),
);

live("offers reading, editing and checking, and nothing that reaches Onshape", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const listed = (yield* agent.request("tools/list", {})) as {
      result: { tools: ReadonlyArray<{ name: string; description: string }> };
    };
    expect(listed.result.tools.map(({ name }) => name).sort()).toEqual([
      "cad_check",
      "cad_edit",
      "cad_milestone",
      "cad_read",
      "cad_start",
    ]);
    const descriptions = Object.fromEntries(
      listed.result.tools.map(({ name, description }) => [name, description]),
    );
    for (const name of ["cad_read", "cad_edit"])
      expect(descriptions[name]).toContain(
        "one part even from a multi-part import or derived feature",
      );
    expect(descriptions.cad_edit).toContain("deletePart");
    expect(descriptions.cad_edit).toMatch(/current drawing.*outside the mirror.*cad_view/i);
    for (const tool of listed.result.tools.filter(
      ({ name }) => name === "cad_edit" || name === "cad_check",
    )) {
      expect(tool.description).toMatch(/one or two sentences/i);
      expect(tool.description).toContain("unless cad_edit asks for one cad_check");
      expect(tool.description).not.toMatch(
        /call again|until verified|wait for an active|use cad_check/i,
      );
    }
    const sendsNothing = ["cad_read", "cad_milestone", "cad_start"];
    for (const tool of listed.result.tools.filter(({ name }) => !sendsNothing.includes(name)))
      expect(tool.description).toMatch(/only the user can send/i);
    const asked = agent.copies.calls.length;
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "delete", featureId: ids.bore }],
    });
    // Nothing here is certain before the user sends it, and a check of its own says what this edit just said.
    const checked = yield* agent.call("cad_check");
    expect(checked.rebuilt.join(" ")).not.toMatch(/Onshape|cad_check/);
    expect(checked.notChecked).toBeUndefined();
    expect(checked.changes).toEqual(["As cad_edit just listed them."]);
    const { changes } = yield* agent.call("cad_check");
    expect(changes).toEqual(['Deleted "Bore"']);
    yield* agent.call("cad_milestone", { revision: 2, name: "Without the bore" });
    expect(agent.copies.calls).toHaveLength(asked);
  }),
);

live("a check lists the changes to who has not heard them, or not of this draft", () =>
  Effect.gen(function* () {
    const { call, drafts, editAsUser, handOver, revision } = yield* emptyPart();
    const { changes } = yield* call("cad_edit", {
      revision,
      edits: adding(...blocks("rail", "Rail", [0])),
    });
    // The user's edit reads the same in the list, but it is not the draft that the agent heard of.
    const sketch = featureIn(drafts, "railSketch");
    const entities = Array.isArray(sketch.entities) ? sketch.entities.toReversed() : [];
    yield* editAsUser([{ _tag: "update-feature", feature: { ...sketch, entities } }]);
    expect((yield* call("cad_check")).changes).toEqual(changes);
    const next = yield* call("cad_edit", {
      revision: drafts.get(mine)!.revision,
      edits: [update("rail", quantity("depth", "8 mm"))],
    });
    yield* handOver;
    expect((yield* call("cad_check")).changes).toEqual(next.changes);
  }),
);

live("an agent hears that the user went back, until somebody edits the draft", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { mirror } = agent.copies;
    yield* agent.call("cad_milestone", { revision: 1, name: "Bracket" });
    const remove = (featureId: string) => [{ action: "delete", featureId }];
    const { revision } = yield* agent.call("cad_edit", { revision: 1, edits: remove(ids.bore) });
    expect((yield* agent.call("cad_read")).warning).toBeUndefined();

    const milestones = mirror.milestones({ threadId: mine }).pipe(Stream.runHead);
    const { milestoneId } = Option.getOrThrow(yield* milestones)[0]!;
    yield* mirror.restoreMilestone({ threadId: mine, milestoneId, revision });
    const says = 'The user went back to the milestone "Bracket".';
    expect(yield* agent.refusal("cad_edit", { revision, edits: remove(ids.drill) })).toContain(
      says,
    );
    expect(yield* agent.refusal("cad_milestone", { revision, name: "Late" })).toContain(says);
    const read = yield* agent.call("cad_read");
    expect(read.warning).toContain(says);
    expect(read.warning).toContain('is saved as the milestone "Before going back"');
    expect((yield* agent.call("cad_read", { featureId: ids.bore })).warning).toContain(says);

    // Its next edit may be of something that went away with that.
    yield* mirror.restoreMilestone({
      threadId: mine,
      milestoneId: Option.getOrThrow(yield* milestones)[1]!.milestoneId,
      revision: read.revision,
    });
    const gone = { revision: read.revision, edits: remove(ids.bore) };
    expect(yield* agent.refusal("cad_edit", gone)).toContain("The user went back");
    yield* mirror.restoreMilestone({
      threadId: mine,
      milestoneId,
      revision: read.revision + 1,
    });

    // It has read that, and goes on from there.
    const next = yield* agent.call("cad_edit", {
      revision: read.revision + 2,
      edits: remove(ids.bore),
    });
    expect((yield* agent.call("cad_read")).warning).toBeUndefined();
    expect(
      yield* agent.refusal("cad_edit", { revision: next.revision - 1, edits: remove(ids.drill) }),
    ).not.toContain("went back");
  }),
);

live("an agent finds the feature its edit broke, and fixes it, without Onshape", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const asked = agent.copies.calls.length;
    const check = Effect.map(agent.call("cad_check"), ({ rebuilt }) => rebuilt);
    yield* agent.build;
    expect(yield* check).toEqual(["The whole draft was rebuilt on this computer."]);

    // Boss is drawn, but its new depth leaves the bore point without the face it picked.
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(ids.boss, quantity("depth", "2 mm"))],
    });
    const [broken = "", ...more] = yield* check;
    expect(broken).toContain(`stopped at "Bore point" (${ids.borePoint})`);
    expect(more).toContain('Drawn locally: "Boss"');
    expect(more.join(" ")).not.toMatch(/cad_check|wait for/i);
    expect([broken, ...more].join(" ")).not.toMatch(/Onshape (?:rebuilt|failed|refused)/);

    yield* agent.call("cad_edit", {
      revision: saved.revision,
      edits: [update(ids.boss, quantity("depth", "#thk + 20 mm"))],
    });
    expect((yield* check)[0]).toMatch(/^The whole draft was rebuilt/);
    expect(agent.copies.calls).toHaveLength(asked);
  }),
);

live("says which changes this computer could not rebuild", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const foreign = { ...bracket.features[3], namespace: "d0123::e4567" };
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        update(ids.thickness, quantity("lengthValue", "14 mm")),
        {
          action: "add",
          afterFeatureId: ids.boss,
          feature: { ...foreign, featureId: "FMine_1", name: "Someone's feature" },
        },
      ],
    });
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      'The local rebuild stopped at "Someone\'s feature" (FMine_1).',
      'Drawn locally: "#thk"',
      'Not drawn locally: "Someone\'s feature"',
    ]);
    // Older saved drawings do not carry a per-edit report.
    agent.picture(({ coverage: _, ...result }) => result);
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      expect.stringContaining(
        'stopped at "Someone\'s feature" (FMine_1): A custom feature from another',
      ),
      expect.stringContaining("local limitation"),
      'Not rebuilt locally: "Someone\'s feature" (added).',
    ]);
  }),
);

// A generic stop can be unrelated to the picked face. Only explain an
// added feature that the current drawing lacks, even on the next check.
live("traces the undrawn guide to its point on a custom face", () =>
  Effect.gen(function* () {
    const agent = yield* connect(pulley);
    const answer = yield* agent.call("cad_edit", { revision: 1, edits: adding(guide) });
    const hint =
      /Mirror guide.*shaft.start.*Pitch sketch.*custom feature.*Pulley grooves.*Built-in planes.*ordinary sketches/;
    expect.soft(answer.rebuilt.join(" ")).toMatch(hint);
    expect.soft((yield* agent.call("cad_check")).rebuilt.join(" ")).toMatch(hint);
    const source = agent.drafts.get(mine)!.manifest!.source;
    agent.picture((result) => ({
      ...result,
      coverage: {
        source,
        features: [{ featureId: OnshapeFeatureId.make("guide"), name: guide.name, drawn: true }],
        sizes: [],
      },
    }));
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).not.toContain("shaft.start");
  }),
);

live("names a direct custom face on an added sketch without blaming a built-in plane", () =>
  Effect.gen(function* () {
    const agent = yield* connect(pulley);
    const direct = {
      ...plateSketch,
      featureId: "bore",
      name: "Bore sketch",
      parameters: [
        query("sketchPlane", 'query=qCreatedBy(makeId("FABCDEFGHIJKLMN_0"), EntityType.FACE);'),
      ],
    };
    const answer = yield* agent.call("cad_edit", {
      revision: 1,
      edits: adding({ ...plateSketch, featureId: "other", name: "Plain sketch" }, direct, guide),
    });
    const lines = answer.rebuilt.filter((line) => line.includes("Pulley grooves"));
    expect(lines).toEqual([
      expect.stringMatching(/Bore sketch.*custom feature.*Pulley grooves/),
      expect.stringMatching(
        /Mirror guide.*shaft.start.*Pitch sketch.*custom feature.*Pulley grooves/,
      ),
    ]);
    expect(lines[0]).not.toContain("Plain sketch");
  }),
);

live("traces a hole's point pick to a sketch on a custom face", () =>
  Effect.gen(function* () {
    const spot = bracket.features.find((f) => f.featureId === ids.borePoint)!;
    const bore = bracket.features.find((f) => f.featureId === ids.bore)!;
    const agent = yield* connect([
      ...pulley,
      {
        ...spot,
        name: "Spot",
        parameters: [
          query("sketchPlane", 'query=qCreatedBy(makeId("FABCDEFGHIJKLMN_0"), EntityType.FACE);'),
        ],
      },
    ]);
    const answer = yield* agent.call("cad_edit", { revision: 1, edits: adding(bore) });
    expect(answer.rebuilt.join(" ")).toMatch(
      /Bore.*points in "Spot".*custom feature.*Pulley grooves/,
    );
  }),
);

live("identifies a new unsupported feature that precedes the original stop", () =>
  Effect.gen(function* () {
    const foreign = { ...bracket.features[3], namespace: "d0123::e4567", parameters: [] };
    const agent = yield* connect([
      ...bracket.features,
      { ...foreign, featureId: "FOriginal_1", name: "Original" },
    ]);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "add",
          afterFeatureId: ids.boss,
          feature: { ...foreign, featureId: "FNew_1", name: "New cut" },
        },
      ],
    });
    const { rebuilt } = yield* agent.call("cad_check");
    expect(rebuilt.join(" ")).toContain('stopped at "New cut" (FNew_1)');
    const source = agent.drafts.get(mine)!.manifest!.source;
    const cut = { featureId: OnshapeFeatureId.make("FNew_1"), name: "New cut" };
    for (const drawn of [false, true]) {
      agent.picture((result) => ({
        ...result,
        coverage: { source, features: [{ ...cut, drawn }], sizes: [] },
      }));
      const answer = yield* agent.call("cad_check");
      expect(answer.rebuilt.join(" ").includes('stopped at "New cut" (FNew_1)')).toBe(!drawn);
      expect(answer.rebuilt.join(" ")).not.toContain("custom feature");
    }
  }),
);

// A size can have known misses and uncertain ones together. Empty lists
// must not imply any part was drawn, and a drawn size needs no warning.
live("cad_check distinguishes uncertain parts from known misses", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.build;
    const source = agent.drafts.get(mine)!.manifest!.source;
    const size = { elementId: source.elementId, drawn: false };
    agent.picture((result) => ({
      ...result,
      modelId: null,
      stop: { reason: "not-supported", featureId: null, message: "Incomplete" },
      partly: {
        modelId: result.modelId!,
        made: [],
        features: [],
        leftOut: [],
        doubtful: [],
        missesParts: true,
      },
      coverage: {
        source,
        features: [],
        sizes: [
          { ...size, name: "pinGap", uncertainParts: ["Clip 1", "Clip 2"] },
          { ...size, name: "wall", missingParts: ["Cap"], uncertainParts: ["Belt"] },
          { ...size, name: "width", uncertainParts: [] },
          { ...size, name: "depth", drawn: true, uncertainParts: ["Lid"] },
        ],
      },
    }));
    const check = yield* agent.call("cad_check");
    expect
      .soft(check.rebuilt)
      .toEqual([
        "#pinGap may not show on every part yet: Clip 1–2.",
        'Partly drawn locally: "wall". Not drawn for "Cap".',
        "#wall may not show on every part yet: Belt.",
        'Not drawn locally: "width"',
        'Drawn locally: "depth"',
      ]);
    expect(check.notChecked).not.toContain("Some parts are missing from the drawing.");
  }),
);

live("names only the missing parts of a partially drawn size", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.build;
    const source = agent.drafts.get(mine)!.manifest!.source;
    const size = { elementId: source.elementId, drawn: false };
    agent.picture((result) => ({
      ...result,
      coverage: {
        source,
        features: [],
        sizes: [
          { ...size, name: "height", missingParts: ["Cap", "Bolt"], reason: "Unknown" },
          { ...size, name: "depth", missingParts: [] },
          { ...size, name: "width" },
          { ...size, name: "radius", drawn: true, missingParts: ["Cap"] },
        ],
      },
    }));
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      'Partly drawn locally: "height". Not drawn for "Cap", "Bolt".',
      'Not drawn locally: "depth"',
      'Not drawn locally: "width"',
      'Drawn locally: "radius"',
    ]);
  }),
);

live("tells an agent what the user sees of a part that is only built here in parts", () =>
  Effect.gen(function* () {
    // Onshape's shape is the bracket here: what is built before someone's feature, which does nothing.
    const foreign = {
      ...bracket.features[3],
      namespace: "d0123::e4567",
      featureId: "FTheirs_1",
      name: "Someone's feature",
      parameters: [],
    };
    const agent = yield* connect([...bracket.features, foreign]);
    // A stop inherited from the original part cannot explain why a later edit is missing.
    yield* agent.build;
    const original = yield* agent.call("cad_check");
    expect(original.rebuilt.join(" ")).not.toMatch(/custom feature|Someone's feature/);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(ids.thickness, quantity("lengthValue", "14 mm"))],
    });
    const { rebuilt, parts } = yield* agent.call("cad_check");
    expect(rebuilt).toEqual(['Drawn locally: "#thk"']);
    agent.picture(({ coverage: _, ...result }) => result);
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toContain("1 part built locally");
    expect(rebuilt.join(" ")).not.toMatch(/not checked by Onshape|May be out of date|cad_check/i);
    expect(parts.join(" ")).toContain(" mm along X, Y, Z");
    // Drawing the edited feature doesn't require rebuilding an unrelated custom feature.
    const source = agent.drafts.get(mine)!.manifest!.source;
    const drawn = {
      featureId: OnshapeFeatureId.make(ids.thickness),
      name: "Thickness",
      drawn: true,
    };
    const missed = {
      featureId: OnshapeFeatureId.make("FTheirs_1"),
      name: "Cap",
      drawn: false,
      reason: "A custom feature was not supported.",
    };
    agent.picture((result) => ({
      ...result,
      coverage: { source, features: [drawn, missed], sizes: [] },
    }));
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      'Drawn locally: "Thickness"',
      'Not drawn locally: "Cap"',
    ]);
    agent.picture((result) => ({
      ...result,
      coverage: {
        source,
        features: [],
        sizes: [],
        looks: [
          { madeBy: drawn.featureId, nth: 0, name: "Outer", drawn: true },
          { madeBy: drawn.featureId, nth: 1, name: "Inner", drawn: false },
        ],
      },
    }));
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      'Name or color not applied locally: "Inner".',
    ]);
    agent.picture((result) => ({
      ...result,
      coverage: {
        source,
        features: [],
        sizes: [],
        looks: [{ madeBy: drawn.featureId, nth: 0, name: "Outer", drawn: true }],
      },
    }));
    expect((yield* agent.call("cad_check")).rebuilt).toEqual([
      'Name or color applied locally: "Outer".',
    ]);
    const failure = {
      featureId: OnshapeFeatureId.make(ids.bore),
      reason: "failed",
      message: "No intersecting body",
    } as const;
    agent.picture(({ originalStop: _, ...result }) => ({
      ...result,
      partly: { ...result.partly!, bodyPreview: true },
      stop: failure,
      coverage: { source, features: [drawn], sizes: [] },
    }));
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toContain("No intersecting body");
    agent.picture((result) => ({
      ...result,
      partly: { ...result.partly!, bodyPreview: true },
      stop: failure,
      originalStop: failure,
    }));
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).not.toContain(
      "No intersecting body",
    );
    agent.picture((result) => ({ ...result, coverage: { source, features: [], sizes: [] } }));
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).not.toContain("Drawn locally");
    agent.picture((result) => ({
      ...result,
      coverage: {
        source: { ...source, elementId: OnshapeElementId.make("7".repeat(24)) },
        features: [drawn],
        sizes: [],
      },
    }));
    expect((yield* agent.call("cad_check")).rebuilt[0]).toContain("No local result");
  }),
);

live("an agent keeps a milestone of what it saw, and cannot go back to one", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { mirror } = agent.copies;
    const milestones = mirror
      .milestones({ threadId: mine })
      .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    expect(yield* agent.call("cad_milestone", { revision: 1, name: "Bracket" })).toEqual({
      saved: "Bracket",
      features: 14,
    });
    expect(yield* milestones).toMatchObject([
      { name: "Bracket", author: "agent", draftRevision: 1, canRestore: true },
    ]);

    // The user edits meanwhile, so what the agent wants to keep is not what it saw.
    yield* agent.editAsUser([
      { _tag: "delete-feature", featureId: OnshapeFeatureId.make(ids.bore) },
    ]);
    expect(
      yield* agent.refusal("cad_milestone", { revision: 1, name: "Without looking" }),
    ).toContain("Use cad_read again");
    yield* agent.refusal("cad_milestone", { revision: 2, name: "  " });
    expect(yield* milestones).toHaveLength(1);

    // Its own edits in the working file are not in the milestone, so it must hear of it.
    yield* agent.copies.overwriteWorkingFile(mine, "{}");
    const { warning } = yield* agent.call("cad_milestone", { revision: 2, name: "No bore" });
    expect(warning).toContain("features.json");
  }),
);

live("changes a size held in a variable and keeps every other field", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const before = featureIn(agent.drafts, ids.thickness);
    const list = yield* agent.call("cad_read");
    expect(list.features?.[3]).toBe(
      `4. ${ids.base} extrude "Base" operationType=NEW, endBound=BLIND, depth=#thk`,
    );
    const one = yield* agent.call("cad_read", { featureId: ids.thickness });
    expect(one.usedBy).toHaveLength(3);

    const edited = yield* agent.call("cad_edit", {
      revision: list.revision,
      edits: [update(ids.thickness, { parameterId: "lengthValue", expression: "14 mm" })],
    });
    expect(edited.changes).toEqual(['Edited "#thk" lengthValue: 12 mm -> 14 mm']);
    expect(edited.problems).toEqual([]);
    expect((yield* agent.history)[0]).toMatchObject({ revision: 2, author: "agent" });
    const after = featureIn(agent.drafts, ids.thickness);
    expect(JSON.stringify(after).replace("14 mm", "12 mm")).toBe(JSON.stringify(before));
    const again = yield* agent.call("cad_read");
    expect(again.variables).toContain(`#thk: lengthValue=14 mm (feature ${ids.thickness})`);
  }),
);

const SIZES = "a".repeat(24);
const size = (name: string, expression: string) => ({
  name,
  type: "LENGTH",
  expression,
  value: "0.08 meter",
  description: "",
});
/** The part and another one use this table. The bracket has its own #thk. */
const sizes = {
  variableStudioReference: { referenceElementId: SIZES },
  variables: [size("span", "80 mm"), size("half", "#span / 2"), size("thk", "3 mm")],
};
const standards = {
  variableStudioReference: {
    referenceElementId: "b".repeat(24),
    referenceDocumentId: "c".repeat(24),
  },
  variables: [size("pitch", "5 mm")],
};
const setSpan = (expression: string, more = {}) => ({
  action: "set_variable",
  table: "Sizes",
  name: "span",
  expression,
  ...more,
});

// Returning at two seconds hides the size result. Waiting eight for every
// edit stalls ordinary work. A timed-out edit can only name synced uses.
for (const [kind, seconds, deadline] of [
  ["shared", 3, 3],
  ["local", 7, 7],
  ["shared", 9, 8],
  ["feature", 3, 2],
  ["mixed", 3, 2],
  ["custom", 3, 2],
] as const)
  live(`cad_edit local deadline for ${kind} at ${seconds}s`, () =>
    Effect.gen(function* () {
      const shared = kind === "shared" || kind === "mixed";
      const agent = yield* connect(
        shared
          ? bracket.features.slice(1)
          : kind === "custom"
            ? [...bracket.features, unbuilt("grid"), unbuilt("untouched")]
            : bracket.features,
        shared ? [{ ...sizes, variables: [size("width", "80 mm"), size("thk", "3 mm")] }] : [],
      );
      yield* agent.build;
      const started = yield* Deferred.make<void>();
      agent.holdStart(
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.sleep(seconds * 1000))),
      );
      const edits = [
        ...(shared ? [setSpan("96 mm", { name: "#width" })] : []),
        // The synced part defines its own #thk before the extrusions that use it.
        ...(seconds === 9 ? [setSpan("5 mm", { name: "thk" })] : []),
        ...(kind === "local" ? [update(ids.width, quantity("lengthValue", "96 mm"))] : []),
        ...(kind === "custom"
          ? [
              update(ids.boss, quantity("depth", "15 mm")),
              { action: "update", featureId: "grid", changes: { name: "Floor ribs" } },
            ]
          : []),
        ...(kind === "feature" || kind === "mixed"
          ? [{ action: "update", featureId: ids.bore, changes: { name: "Renamed bore" } }]
          : []),
      ];
      const running = yield* Effect.forkChild(
        Effect.gen(function* () {
          const answer = yield* agent.call("cad_edit", { revision: 1, edits });
          return { answer, at: yield* Clock.currentTimeMillis };
        }),
      );
      yield* Deferred.await(started);
      const start = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust(deadline * 1000);
      const { answer, at } = yield* Fiber.join(running);
      expect(at - start).toBe(deadline * 1000);
      const reply = answer.rebuilt.join(" ");
      expect.soft(reply.includes("cad_check once")).toBe(seconds > deadline && deadline === 2);
      if (kind === "custom") {
        expect.soft(reply).toContain("Floor ribs");
        expect.soft(reply).not.toContain("Special");
        const checked = yield* agent.call("cad_check");
        expect(checked.rebuilt.join(" ")).toContain("saved in the draft");
        expect(checked.rebuilt.join(" ")).toContain("have not seen the result");
        expect(agent.scheduled).toEqual([answer.revision]);
      }
      if (seconds <= deadline) {
        expect(answer.rebuilt.join(" ")).toContain("Changed: Boss (1 of 1 part)");
        expect(answer.rebuilt.join(" ")).not.toContain("is used by");
      } else {
        expect(answer.rebuilt[0]).toContain("picture follows");
        expect(answer.rebuilt.join(" ")).not.toContain("#thk is used by");
        expect(answer.rebuilt.join(" ").includes("#width is used by Base sketch")).toBe(
          deadline === 8,
        );
        yield* TestClock.adjust((seconds - deadline) * 1000);
        expect(yield* agent.finished).toBe(answer.revision);
        if (deadline === 8)
          expect((yield* agent.call("cad_read")).preview?.join(" ")).toContain("Changed: Boss");
      }
    }),
  );

// A named part still uses the assembly budget. A variable can be listed
// for editing even when the part imports that name from another table.
live("a named assembly part keeps the two-second local budget", () =>
  Effect.gen(function* () {
    let robot:
      | Effect.Success<ReturnType<CadAssemblies.CadAssemblies["Service"]["read"]>>
      | undefined;
    const agent = yield* connect(bracket.features, [sizes], () =>
      robot ? Effect.succeed(robot) : Effect.die("no robot"),
    );
    const source = agent.drafts.get(mine)!.manifest!.source;
    robot = {
      revision: 7,
      assembly: {
        formatVersion: 1,
        name: "Robot",
        ref: { ...source, elementId: OnshapeElementId.make("b".repeat(24)) },
        sources: [{ ...source, versionId: null, configuration: "default" }],
        pieces: [
          {
            name: "Bracket",
            path: ["bracket"],
            state: "shown",
            kind: "part",
            transform: null,
            isHidden: false,
            shape: { source: 0, partId: "body" },
          },
        ],
      },
    };
    expect(
      yield* agent.refusal("cad_edit", { revision: 1, part: "Bracket", steps: "delete" }),
    ).toMatch(/Part Studio/);
    yield* agent.build;
    agent.holdStart(Effect.sleep("10 seconds"));
    const [answer, elapsed] = yield* timed(
      agent.call("cad_edit", {
        revision: 1,
        part: "Bracket",
        edits: [update(ids.width, quantity("lengthValue", "96 mm"))],
      }),
    );
    yield* TestClock.adjust("10 seconds");
    expect(answer.rebuilt).toEqual(["Saved in the draft. The picture follows."]);
    expect(elapsed).toBeLessThan(5000);
  }),
);
live("the size fallback ignores an identically named row in a different table", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features.slice(1), [
      {
        ...sizes,
        variables: [size("span", "80 mm")],
        whole: [size("span", "80 mm"), size("width", "20 mm")],
      },
      {
        variableStudioReference: { referenceElementId: "b".repeat(24) },
        variables: [size("width", "80 mm")],
      },
    ]);
    yield* agent.build;
    agent.holdStart(Effect.sleep("10 seconds"));
    const [answer] = yield* timed(
      agent.call("cad_edit", {
        revision: 1,
        edits: [setSpan("36 mm", { table: SIZES, name: "width" })],
      }),
    );
    yield* TestClock.adjust("10 seconds");
    expect(answer.rebuilt).toEqual(["Saved in the draft. The picture follows."]);
  }),
);

for (const order of [
  "numeric",
  "robot first",
  "draft first",
  "both",
  "next send",
  "edited during send",
] as const)
  live(`cad_edit carries a shared size across its own checked merge only (${order})`, () =>
    Effect.gen(function* () {
      let robot:
        | Effect.Success<ReturnType<CadAssemblies.CadAssemblies["Service"]["read"]>>
        | undefined;
      const agent = yield* connect(bracket.features, [sizes], () =>
        robot ? Effect.succeed(robot) : Effect.die("robot not opened"),
      );
      const { revision } = yield* agent.call("cad_read");
      yield* agent.call("cad_edit", { revision, edits: [setSpan("90 mm")] });
      const click = agent.drafts.get(mine)!;
      const { source, accountId, apiVersion, featureStatuses, syncedAt } = click.manifest!;
      const microversionId = OnshapeMicroversionId.make("9".repeat(24));
      const table = click.variableStudios[0]!;
      const merged = [
        {
          ...table,
          variables: table.variables.map((row) =>
            row.name === "span" ? { ...row, expression: "90 mm" } : row,
          ),
        },
      ];
      const refreshed = order === "robot first" || order === "both";
      robot = {
        revision: refreshed ? 11 : 7,
        assembly: {
          formatVersion: 1,
          name: "Robot",
          pieces: [],
          sources: [],
          ref: {
            ...source,
            elementId: OnshapeElementId.make("a".repeat(24)),
            ...(refreshed && { microversionId }),
          },
        },
        studios: refreshed ? merged : [table],
        ...(refreshed && {
          mergedFrom: { revision: 7, draftRevision: click.revision, base: source },
        }),
      };
      const takeover = agent.copies.mirror.sync({
        threadId: mine,
        discardRevision: click.revision,
        expectedMicroversionId: microversionId,
        sent: {
          plan: {
            source,
            draftRevision: click.revision,
            operations: [],
            variableChanges: click.variableChanges,
          },
          accountId,
          apiVersion,
          featureIds: {},
          historySince: click.historySince,
          workingFeatures: click.workingFeatures,
          merged: {
            batchId: CadBatchId.make("span"),
            mainAt: syncedAt,
            microversionId,
            variableStudios: merged,
            tabs: [
              {
                elementId: source.elementId,
                features: click.baseFeatures,
                featureStatuses,
                serializationVersion: "1.2.26",
                libraryVersion: 3149,
              },
            ],
          },
        },
      });
      if (order === "edited during send") {
        const newer = yield* agent.call("cad_edit", {
          revision: click.revision,
          edits: [setSpan("100 mm")],
        });
        yield* takeover;
        const current = yield* agent.copies.mirror.readDraft({ threadId: mine });
        expect(current.variableStudios[0]?.variables[0]?.expression).toBe("90 mm");
        expect(current.variableChanges).toEqual([
          { elementId: SIZES, name: "span", expression: "100 mm" },
        ]);
        const why = yield* agent.refusal("cad_edit", {
          revision: newer.revision,
          edits: [setSpan("#span + 12 in")],
        });
        expect(why).toContain('"100 mm"');
        expect(agent.drafts.get(mine)?.revision).toBe(current.revision);
        yield* agent.call("cad_edit", {
          revision: newer.revision,
          edits: [setSpan("100 mm + 12 in")],
        });
        expect(agent.drafts.get(mine)?.variableChanges).toEqual([
          { elementId: SIZES, name: "span", expression: "100 mm + 12 in" },
        ]);
        return;
      }
      if (order !== "robot first") yield* takeover;
      if (order === "next send") {
        // A normal edit follows the first takeover. The next robot gets
        // ahead of that draft before the second takeover finishes.
        const main = yield* agent.copies.mirror.readDraft({ threadId: mine });
        yield* agent.call("cad_edit", { revision: main.revision, edits: [setSpan("80 mm")] });
        const next = agent.drafts.get(mine)!;
        robot = {
          ...robot,
          revision: 12,
          assembly: {
            ...robot.assembly,
            ref: {
              ...robot.assembly.ref,
              microversionId: OnshapeMicroversionId.make("8".repeat(24)),
            },
          },
          studios: [table],
          mergedFrom: { revision: 11, draftRevision: next.revision, base: next.manifest!.source },
        };
        yield* agent.call("cad_edit", {
          revision: `A11-${next.revision}`,
          edits: [setSpan("85 mm")],
        });
        expect(agent.drafts.get(mine)?.variableChanges).toEqual([
          { elementId: SIZES, name: "span", expression: "85 mm" },
        ]);
        return;
      }
      const returning = {
        revision: order === "numeric" ? click.revision : `A7-${click.revision}`,
        edits: [setSpan("80 mm")],
      };
      expect(
        yield* agent.refusal("cad_edit", { ...returning, revision: `A6-${click.revision}` }),
      ).toMatch(/assembly or draft changed/i);
      yield* agent.call("cad_edit", returning);
      if (order === "robot first") yield* takeover;
      expect((yield* agent.copies.mirror.readDraft({ threadId: mine })).variableChanges).toEqual([
        { elementId: SIZES, name: "span", expression: "80 mm" },
      ]);
      expect(yield* agent.refusal("cad_edit", returning)).toMatch(/draft changed/i);
    }),
  );

live("a shared size edit reports the previous preview refusal", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes]);
    yield* agent.show(refusedPreview);
    const edited = yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("90 mm")] });
    expect(edited.preview?.join(" ")).toMatch(/revision 1 before this edit.*Radius too large/);
    expect(edited.rebuilt.join(" ")).not.toContain("Answer now");
  }),
);

live("G2 G3 G4 G8 sets a shared size and names who else it changes", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes]);
    const { variables, revision } = yield* agent.call("cad_read");
    expect(variables?.slice(-4)).toEqual([
      `Variable Studio "Sizes" (${SIZES}), also available in Sample part. Its sizes, for set_variable:`,
      '#span: 80 mm (in "Sizes")',
      '#half: #span / 2 (in "Sizes")',
      '#thk: 3 mm (in "Sizes", but this part sets its own)',
    ]);
    const thicker = update(ids.thickness, { parameterId: "lengthValue", expression: "14 mm" });
    const edited = yield* agent.call("cad_edit", {
      revision,
      edits: [setSpan("90 mm"), thicker, setSpan("100 mm", { table: SIZES, name: "#span" })],
    });
    const line =
      'Set #span in Variable Studio "Sizes" (also available in Sample part): 80 mm -> 100 mm';
    expect(edited.changes).toEqual([line, 'Edited "#thk" lengthValue: 12 mm -> 14 mm']);
    expect(edited.problems).toEqual([]);
    expect(agent.drafts.get(mine)?.variableChanges).toEqual([
      { elementId: SIZES, name: "span", expression: "100 mm" },
    ]);
    expect((yield* agent.call("cad_check")).changes).toEqual(["As cad_edit just listed them."]);
    expect((yield* agent.call("cad_check")).changes[0]).toBe(line);
    expect((yield* agent.call("cad_read", { search: "span" })).variables).toContain(
      '#span: 100 mm (in "Sizes", 80 mm in Onshape)',
    );
    // An edit of features alone leaves the values, and the old value again is no change.
    yield* agent.call("cad_edit", {
      revision: edited.revision,
      edits: [{ action: "delete", featureId: ids.drill }],
    });
    expect(agent.drafts.get(mine)?.variableChanges).toHaveLength(1);
    const back = yield* agent.call("cad_edit", {
      revision: edited.revision + 1,
      edits: [setSpan("80 mm")],
    });
    expect(back.changes.some((change) => change.startsWith("Set"))).toBe(false);
  }),
);

live("G1 G6 refuses a shared size that is not there, and saves nothing of the call", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes, standards]);
    const { variables } = yield* agent.call("cad_read");
    expect(variables).toContain("#pitch: 5 mm (from a Variable Studio, not editable here)");
    const thicker = update(ids.thickness, { parameterId: "lengthValue", expression: "14 mm" });
    for (const [edit, reason] of [
      [setSpan("1 mm", { table: "Team" }), `"Sizes" (${SIZES})`],
      [setSpan("1 mm", { name: "pitch" }), "It has #span, #half, #thk."],
      [setSpan(" "), "#span needs an expression."],
    ] as const) {
      const refusal = yield* agent.refusal("cad_edit", { revision: 1, edits: [thicker, edit] });
      expect(refusal).toContain(reason);
      expect(refusal).toContain("Nothing was saved.");
    }
    expect(agent.drafts.get(mine)).toMatchObject({ revision: 1, operations: [] });
  }),
);

live("G13 lists sizes that Onshape gives only the value of, and lets features use them", () =>
  Effect.gen(function* () {
    const nested = (name: string, value: string | null) => ({
      ...size(name, ""),
      expression: null,
      value,
    });
    const agent = yield* connect(bracket.features, [
      sizes,
      {
        variableStudioReference: { referenceElementId: "b".repeat(24) },
        variables: [nested("corner", "0.07 meter"), nested("tilt", null), size("wall", "3 mm")],
      },
      // The part's own table, with one that no feature here makes.
      {
        variableStudioReference: null,
        variables: [size("thk", "12 mm"), nested("length", "0.2 meter")],
      },
    ]);
    const { variables } = yield* agent.call("cad_read");
    const fixed = "from a Variable Studio, not editable here";
    const unsaid = "Onshape does not say how it is worked out";
    expect(variables?.slice(-4)).toEqual([
      `#corner: 70 mm (${fixed}, ${unsaid})`,
      `#tilt: no value (${fixed}, ${unsaid})`,
      `#wall: 3 mm (${fixed})`,
      `#length: 200 mm (from Onshape, not editable here, ${unsaid})`,
    ]);
    const thicker = update(ids.thickness, {
      parameterId: "lengthValue",
      expression: "#corner / 5",
    });
    const { problems, revision } = yield* agent.call("cad_edit", { revision: 1, edits: [thicker] });
    expect(problems).toEqual([]);

    // Which of them have the new size inside, nobody can tell.
    yield* agent.call("cad_edit", { revision, edits: [setSpan("90 mm")] });
    const now = (yield* agent.call("cad_read")).variables;
    const maybe = "may change with the draft's new values";
    expect(now).toContain(`#corner: 70 mm (${fixed}, ${unsaid}, ${maybe})`);
    expect(now).toContain(`#wall: 3 mm (${fixed})`);
  }),
);

// The part's imported rows can be a subset in another order. Only an
// actual later row in the edited studio warrants a forward-read warning.
live("warns on saved forward reads in the same studio only for the final formula just edited", () =>
  Effect.gen(function* () {
    const bottom = size("bottom", "1 mm");
    const drop = size("drop", "3 mm");
    const top = size("top", "20 mm");
    const agent = yield* connect(bracket.features, [
      { ...sizes, variables: [top, drop], whole: [drop, top, bottom] },
      {
        variableStudioReference: { referenceElementId: "d".repeat(24) },
        variables: [size("other", "7 mm")],
      },
      standards,
    ]);
    const edit = (expression: string) => setSpan(expression, { name: "drop", table: SIZES });
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [edit("#top - #bottom + #top"), update(ids.boss, quantity("depth", "15 mm"))],
    });
    expect(saved.revision).toBe(2);
    expect
      .soft(saved.warning)
      .toBe(
        "#drop uses #top and #bottom, which are defined further down. Use only variables above #drop.",
      );
    const earlier = yield* agent.call("cad_edit", {
      revision: saved.revision,
      edits: [setSpan("#drop + 1 mm", { name: "bottom", table: SIZES })],
    });
    expect(earlier.warning).toBeUndefined();
    const replaced = yield* agent.call("cad_edit", {
      revision: earlier.revision,
      edits: [edit("#bottom"), edit("#other + #pitch")],
    });
    expect(replaced.warning).toBeUndefined();
  }),
);

// A self-reference cannot use the row's previous value. Preserve the whole
// draft, show the current formula and check only the final edit to each row.
live("refuses a shared size referencing itself before saving any edit", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes]);
    const half = (expression: string) => setSpan(expression, { name: "#half", table: SIZES });
    const refused = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [
        setSpan("90 mm"),
        update(ids.boss, quantity("depth", "15 mm")),
        half("#half + 12 in"),
      ],
    });
    expect(refused).toMatch(/#half.*itself.*#span \/ 2.*Nothing was saved/);
    expect(agent.drafts.get(mine)).toMatchObject({
      revision: 1,
      variableChanges: [],
      operations: [],
    });
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [half("#half + 12 in"), half("#span / 2 + 12 in")],
    });
    expect(saved.revision).toBe(2);
    const again = yield* agent.refusal("cad_edit", {
      revision: 2,
      edits: [half("30 mm"), half("max(1 in, #half)")],
    });
    expect(again).toContain("#span / 2 + 12 in");
    expect(agent.drafts.get(mine)).toMatchObject({
      revision: 2,
      variableChanges: [{ name: "half", expression: "#span / 2 + 12 in" }],
    });
  }),
);

live("shared size references after unreadable inputs still prevent a save", () =>
  Effect.gen(function* () {
    const agent = yield* connect([], [sizes]);
    for (const expression of ["=#span + 12 in", '1 ft 2" + #span', "12 in #span"]) {
      const why = yield* agent.refusal("cad_edit", { revision: 1, edits: [setSpan(expression)] });
      expect(why).toContain("#span cannot refer to itself");
    }
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("shared size references label shortened formulas and escape quoted expressions", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [],
      [
        {
          ...sizes,
          variables: [
            size("span", "1 mm + ".repeat(80) + "2 mm"),
            { ...size("label", '"old"'), type: "ANY", value: '"old"' },
          ],
        },
      ],
    );
    const long = yield* agent.refusal("cad_edit", { revision: 1, edits: [setSpan("#span")] });
    expect.soft(long).toMatch(/shortened/i);
    const text = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [setSpan("#label", { name: "label" })],
    });
    expect(text).toContain('"\\"old\\""');
  }),
);

live("shared size references use whole names and ignore quoted text", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [],
      [
        {
          ...sizes,
          variables: [
            size("span長", "6.5 in"),
            ...sizes.variables,
            { ...size("label", '"old"'), type: "ANY", value: '"old"' },
          ],
        },
      ],
    );
    const why = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [setSpan("#span長 + 12 in", { name: "span長" })],
    });
    expect(why).toMatch(/#span長.*itself.*6\.5 in/);
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [setSpan("#span長 + 12 in"), setSpan('"#label"', { name: "label" })],
    });
    expect(saved.revision).toBe(2);
    expect(saved.problems).toEqual([]);
  }),
);

live("G5 says what is wrong with a shared size", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes]);
    const { problems, warning } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [setSpan("#half * 2"), setSpan("5 mmm", { name: "half" })],
    });
    expect(warning).toBe(
      "#span uses #half, which is defined further down. Use only variables above #span.",
    );
    expect(problems.map(({ feature, input, problem }) => [feature, input, problem])).toEqual([
      [
        'Variable Studio "Sizes"',
        "#span",
        "Variable #half is not above #span in this Variable Studio.",
      ],
      ['Variable Studio "Sizes"', "#half", expect.stringContaining('"5 mmm" is not valid')],
    ]);
  }),
);

live("cad_read puts the page's shared dimensions first and quotes their descriptions", () =>
  Effect.gen(function* () {
    const features = [
      { ...unbuilt("a"), name: "See #later", parameters: [quantity("depth", "#span / 2")] },
      ...Array.from({ length: 59 }, (_, i) => unbuilt("f" + i)),
      { ...unbuilt("b"), parameters: [quantity("depth", "#later")] },
    ];
    const variables = [
      ...Array.from({ length: 60 }, (_, i) => size("gap" + i, "1 mm")),
      size("later", "5 mm"),
      { ...size("span", "80 mm"), description: 'Clear\nopening "A"' },
      { ...size("opening", "8 mm"), description: "Long ".repeat(100) },
    ];
    const agent = yield* connect(features, [{ ...sizes, variables }]);
    const page = yield* agent.call("cad_read");
    const line = '#span: 80 mm (in "Sizes") "Clear opening \\"A\\""';
    expect(page.variables?.slice(1, 3)).toEqual([line, '#gap0: 1 mm (in "Sizes")']);
    expect(page.variables).toHaveLength(60);
    expect(page.variables?.join()).not.toContain("#later");
    expect((yield* agent.call("cad_read", { cursor: 60 })).variables).toBeUndefined();
    const found = (yield* agent.call("cad_read", { search: "opening" })).variables;
    expect((yield* agent.call("cad_read", { variable: "opening" })).variables).toEqual(found);
    expect((yield* agent.call("cad_read", { variable: "" })).variables).toEqual(page.variables);
    expect((yield* agent.call("cad_read", { variable: "absent" })).variables).toBeUndefined();
    expect(found?.[1]).toMatch(/^#opening: 8 mm .*"Long .*…"$/);
    expect(found?.[1]!.length).toBeLessThan(150);
    expect(found?.[2]).toBe(line);
  }),
);

live("cad_read ranks only visible references before a local assignment", () =>
  Effect.gen(function* () {
    const depth = (id: string, expression: string) => ({
      ...unbuilt(id),
      parameters: [quantity("depth", expression)],
    });
    const agent = yield* connect(
      [
        depth("long", "1 + ".repeat(125) + "#hidden"),
        depth("first", "#width"),
        ...bracket.features.slice(0, 2), // Local #width and #thk.
        depth("last", "#thk"),
      ],
      [
        {
          ...sizes,
          variables: [
            ...Array.from({ length: 30 }, (_, i) => size("gap" + i, "1 mm")),
            size("hidden", "5 mm"),
            size("thk", "1 mm"),
            size("width", "25 mm"),
          ],
        },
      ],
    );
    const page = yield* agent.call("cad_read");
    expect(page.features?.[0]).not.toContain("#hidden");
    const shared = page.variables?.filter((line) => line.includes('(in "Sizes"'));
    expect.soft(shared?.[0]).toContain("#width: 25 mm");
    expect.soft(shared?.join()).not.toMatch(/#hidden:|#thk:/);
  }),
);

live("G7 G10 finds one of many shared sizes, with its table", () =>
  Effect.gen(function* () {
    const many = Array.from({ length: 1_200 }, (_, index) => size(`hole_${index}`, "4 mm"));
    const other = { referenceElementId: "d".repeat(24) };
    const agent = yield* connect(bracket.features, [
      { ...sizes, variables: [...many, size("hole", "5 mm")] },
      { variableStudioReference: other, variables: [size("rib", "8 mm")] },
    ]);
    const header = (id: string) =>
      `Variable Studio "Sizes" (${id}), also available in Sample part. Its sizes, for set_variable:`;
    const all = (yield* agent.call("cad_read")).variables ?? [];
    expect(all.length).toBeLessThan(70);
    expect(all).toContain(header(SIZES));
    expect(all).toContain(header("d".repeat(24)));
    expect(all).toContain('#rib: 8 mm (in "Sizes")');
    expect(all.join()).toContain('more in "Sizes", not shown. Use `search`.');
    // The exact name comes first.
    const found = yield* agent.call("cad_read", { search: "#hole" });
    expect(found.variables?.slice(0, 2)).toEqual([header(SIZES), '#hole: 5 mm (in "Sizes")']);
    expect((yield* agent.call("cad_read", { search: "rib" })).variables).toEqual([
      header("d".repeat(24)),
      '#rib: 8 mm (in "Sizes")',
    ]);
    // G11 A wrong name does not bring all of them.
    const wrong = { ...setSpan("1 mm", { name: "hoel" }), table: SIZES };
    const refusal = yield* agent.refusal("cad_edit", { revision: 1, edits: [wrong] });
    expect(refusal.length).toBeLessThan(800);
    expect(refusal).toContain("search");
  }),
);

live("G4 G12 says which shared sizes this part does not take", () =>
  Effect.gen(function* () {
    const { variables } = sizes;
    const agent = yield* connect(bracket.features, [
      { ...sizes, variables: variables.filter(({ name }) => name !== "span"), whole: variables },
    ]);
    const suppressed = {
      action: "update",
      featureId: ids.thickness,
      changes: { suppressed: true },
    };
    yield* agent.call("cad_edit", { revision: 1, edits: [suppressed] });
    const lines = (yield* agent.call("cad_read")).variables ?? [];
    expect(lines).toContain(
      '#span: 80 mm (in "Sizes", not in this part, so its features cannot use it)',
    );
    expect(lines).toContain('#half: #span / 2 (in "Sizes")');
    expect(lines).toContain('#thk: 3 mm (in "Sizes")');
  }),
);

live("G9 checks a sketch with the new shared size", () =>
  Effect.gen(function* () {
    const { variables } = sizes;
    const agent = yield* connect(bracket.features, [
      { ...sizes, variables: variables.filter(({ name }) => name !== "span"), whole: variables },
    ]);
    // Drawn 50 mm to the right and asked for to the left. #half is 50 mm only with the new #span.
    const mirrored = drawing("bearing", { hole: [50, 30] }, [
      dimension("across", originPoint, "hole.center", "HORIZONTAL", "ANTI_ALIGNED", "#half"),
    ]);
    const { problems: before, revision } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [add(mirrored)],
    });
    const { problems } = yield* agent.call("cad_edit", { revision, edits: [setSpan("100 mm")] });
    return expect([before.length, problems.length]).toEqual([0, 1]);
  }),
);

live("changes one sketch dimension without the rest of the sketch", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const sketch = plateIds.outline;
    const before = JSON.stringify(featureIn(agent.drafts, sketch));
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "update",
          featureId: sketch,
          changes: {
            constraints: [
              {
                entityId: "width",
                parameters: [{ parameterId: "length", expression: "64 mm" }],
              },
            ],
          },
        },
      ],
    });
    expect(JSON.stringify(featureIn(agent.drafts, sketch))).toBe(before.replace("60 mm", "64 mm"));
  }),
);

live("names what a new hole lacks, saves nothing, then takes the complete one", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { feature } = yield* agent.call("cad_read", { featureId: ids.bore });
    const parameters = feature?.parameters ?? [];
    const without = (...names: ReadonlyArray<string>) => ({
      ...feature,
      featureId: "secondBore",
      name: "Second bore",
      parameters: parameters.filter(({ parameterId }) => !names.includes(String(parameterId))),
    });
    // The two inputs Onshape was seen to answer with a bare REGEN_ERROR.
    const message = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [
        update(ids.thickness, { parameterId: "lengthValue", expression: "14 mm" }),
        { action: "add", feature: without("isoHoleTableEx", "tappedDepthV3") },
      ],
    });
    expect(message).toContain('"Second bore" is incomplete, so nothing was saved.');
    expect(message).toContain('isoHoleTableEx: Required input is missing. Add {"btType"');
    expect(message).toContain("tappedDepthV3: Required input is missing.");
    const renamed = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [{ action: "update", featureId: ids.bore, changes: { name: 7 } }],
    });
    expect(renamed).toContain("This is not a feature, so nothing was saved.");
    expect(agent.drafts.get(mine)?.revision).toBe(1);

    const added = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature: without(), afterFeatureId: ids.bore }],
    });
    expect(added.problems).toEqual([]);
    expect(agent.drafts.get(mine)?.workingFeatures[11]?.featureId).toBe("secondBore");
  }),
);

live("names every feature that used a deleted one, compressed picks included", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "delete", featureId: ids.boss }],
    });
    // Onshape saved both picks compressed: the plane under the bore point, and the boss's root edge.
    expect(problems.map(({ feature, input }) => [feature, input])).toEqual([
      ["Bore point", "sketchPlane"],
      ["Root fillet", "entities"],
    ]);
    expect(problems[0]?.problem).toContain(`"Boss" (${ids.boss}), which the draft deleted`);

    const drill = yield* agent.call("cad_edit", {
      revision: 2,
      edits: [{ action: "delete", featureId: ids.drill }],
    });
    expect(drill.problems.map(({ feature, input }) => [feature, input])).toContainEqual([
      "Drill pattern",
      "instanceFunction",
    ]);
    const checked = yield* agent.call("cad_check");
    expect(checked.problems).toEqual(drill.problems);
    expect(drill.changes).toEqual(expect.arrayContaining(['Deleted "Boss"', 'Deleted "Drill"']));
  }),
);

live("says when a pick is saved without saying what it is of", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "delete", featureId: plateIds.plate }],
    });
    const { notChecked } = yield* agent.call("cad_check");
    expect(notChecked?.join("\n")).toContain('"Slot outline"');
  }),
);

live("still says so when Onshape sent its list without the picks' ids", () =>
  Effect.gen(function* () {
    const withoutIds: unknown = JSON.parse(
      JSON.stringify(plate).replaceAll('"deterministicIds":["JDC"]', '"deterministicIds":[]'),
    );
    const agent = yield* connect(withoutIds);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "delete", featureId: plateIds.plate }],
    });
    const { notChecked } = yield* agent.call("cad_check");
    expect(notChecked?.join("\n")).toContain('"Slot outline"');
  }),
);

live("finds bad expressions, unknown variables, and missing or later references", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        update(ids.base, { parameterId: "depth", expression: "#thk + " }),
        update(ids.boss, { parameterId: "depth", expression: "#height" }),
        update(ids.drill, { parameterId: "depth", expression: "thk" }),
        update(
          ids.borePoint,
          query("sketchPlane", 'query=qCreatedBy(makeId("Nope"), EntityType.FACE);'),
        ),
        update(
          ids.bossSketch,
          query("sketchPlane", `query=qCreatedBy(makeId("${ids.bore}"), EntityType.FACE);`),
        ),
      ],
    });
    const found = Object.fromEntries(problems.map((item) => [item.feature, item.problem]));
    expect(found).toEqual({
      Base: 'The expression "#thk + " is not valid: it ends where a value is expected.',
      Boss: "Variable #height does not exist.",
      Drill: 'The expression "thk" is not valid: "thk" is not a unit; a variable is written #thk.',
      "Boss sketch": 'It refers to "Bore", which is not built before it.',
      "Bore point": "It refers to feature Nope, which does not exist.",
    });
    expect(problems.every(({ fix, input }) => fix.length > 0 && input.length > 0)).toBe(true);
  }),
);

for (const [name, { features }] of Object.entries({ bracket, plate: { features: plate } }))
  live(`finds nothing wrong with the ${name}`, () =>
    Effect.gen(function* () {
      // Drawn in the draft of an empty part, so nothing in the list is excused as an old problem.
      const agent = yield* connect([]);
      yield* agent.copies.drawAsUser(mine, features);
      expect((yield* agent.call("cad_check")).problems).toEqual([]);
    }),
  );

live("leaves out problems that were there before the draft", () =>
  Effect.gen(function* () {
    const broken = bracket.features.map((feature) =>
      feature.featureId === ids.boss
        ? { ...feature, parameters: [quantity("depth", "#gone")] }
        : feature,
    );
    const agent = yield* connect(broken);
    expect((yield* agent.call("cad_check")).problems).toEqual([]);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(ids.base, { parameterId: "depth", expression: "#gone" })],
    });
    expect(problems.map(({ feature }) => feature)).toEqual(["Base"]);
  }),
);

live("refuses an edit made on an old revision, and stays in its own thread", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const theirs = agent.drafts.get(other);
    const { revision } = yield* agent.call("cad_read");
    // The user edits in the panel after the agent read.
    const byUser = { _tag: "delete-feature", featureId: OnshapeFeatureId.make(ids.drill) } as const;
    yield* agent.editAsUser([byUser]);
    const message = yield* agent.refusal("cad_edit", {
      revision,
      edits: [{ action: "delete", featureId: ids.bore }],
    });
    expect(message).toContain("The draft changed since that revision. Nothing was saved.");
    expect(agent.drafts.get(mine)?.operations).toEqual([byUser]);
    yield* agent.refusal("cad_read", { threadId: other });
    expect(agent.drafts.get(other)).toEqual(theirs);
  }),
);

live("points to named assembly reads when no draft is selected", () =>
  Effect.gen(function* () {
    const agent = yield* connect(null);
    for (const tool of ["cad_read", "cad_check"])
      expect(yield* agent.refusal(tool)).toMatch(/cad_read with part or variable.*cad_read_robot/);
  }),
);

live("pages a long list without dropping anything", () =>
  Effect.gen(function* () {
    const many = Array.from({ length: 35 }, (_, copy) =>
      plate.map((feature) => ({
        ...feature,
        featureId: `${feature.featureId}_${copy}`,
      })),
    ).flat();
    const agent = yield* connect(many);
    const lines: Array<string> = [];
    for (let cursor: number | null = 0; cursor !== null;) {
      const page: Result = yield* agent.call("cad_read", { cursor });
      expect(JSON.stringify(page).length).toBeLessThan(25_000);
      lines.push(...(page.features ?? []));
      cursor = page.nextCursor ?? null;
    }
    expect(lines).toHaveLength(35 * plate.length);
    expect((yield* agent.call("cad_read", { search: "Slot outline" })).features).toHaveLength(35);
  }),
);

live("pages a large sketch without dropping anything", () =>
  Effect.gen(function* () {
    const large = {
      ...plateSketch,
      entities: Array.from({ length: 40 }, (_, copy) =>
        plateSketch.entities.map((item) => ({ ...item, entityId: `${item.entityId}.${copy}` })),
      ).flat(),
    };
    const drawn = yield* connect([large]);
    const seen: Array<unknown> = [];
    let pages = 0;
    for (let cursor: number | null = 0; cursor !== null; pages += 1) {
      const page: Result = yield* drawn.call("cad_read", { featureId: large.featureId, cursor });
      expect(JSON.stringify(page).length).toBeLessThan(25_000);
      seen.push(...(page.feature?.entities ?? []), ...(page.feature?.constraints ?? []));
      cursor = page.nextCursor ?? null;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toHaveLength(large.entities.length + large.constraints.length);

    // An agent that sends the first page back must not erase what the page left out.
    const { feature } = yield* drawn.call("cad_read", { featureId: large.featureId });
    expect(feature).not.toHaveProperty("constraints");
    const whole = JSON.stringify(drawn.drafts.get(mine)?.workingFeatures);
    yield* drawn.call("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "update",
          featureId: large.featureId,
          changes: { ...feature, constraints: [], parameters: [] },
        },
      ],
    });
    expect(JSON.stringify(drawn.drafts.get(mine)?.workingFeatures)).toBe(whole);
    const unnamed = yield* drawn.refusal("cad_edit", {
      revision: 2,
      edits: [
        {
          action: "update",
          featureId: large.featureId,
          changes: { constraints: [{ constraintType: "FIX" }] },
        },
      ],
    });
    expect(unnamed).toContain("Every item in constraints needs its entityId.");
  }),
);

for (const [name, { features }] of Object.entries({ bracket, plate: { features: plate } }))
  live(`changes nothing when the ${name}'s features are sent back as they were read`, () =>
    Effect.gen(function* () {
      const agent = yield* connect(features);
      const edits: Array<object> = [];
      for (const { featureId } of features) {
        for (let cursor: number | null = 0; cursor !== null;) {
          const page: Result = yield* agent.call("cad_read", { featureId, cursor });
          edits.push({ action: "update", featureId, changes: page.feature });
          cursor = page.nextCursor ?? null;
        }
      }
      yield* agent.call("cad_edit", { revision: 1, edits });
      const draft = agent.drafts.get(mine);
      expect(JSON.stringify(draft?.workingFeatures)).toBe(JSON.stringify(draft?.baseFeatures));
    }),
  );

live("keeps subfeatures that a page left out, and needs an id on every list item", () =>
  Effect.gen(function* () {
    const [, , , child] = bracket.features;
    const agent = yield* connect([
      {
        featureId: "parent",
        featureType: "custom",
        namespace: "custom",
        name: "Parent",
        parameters: [],
        constraints: [],
        subFeatures: Array.from({ length: 40 }, (_, copy) => ({
          ...child,
          featureId: `child${copy}`,
        })),
      },
    ]);
    const whole = JSON.stringify(featureIn(agent.drafts, "parent"));
    const { feature, nextCursor } = yield* agent.call("cad_read", { featureId: "parent" });
    expect(nextCursor).not.toBeNull();
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "update", featureId: "parent", changes: feature }],
    });
    expect(JSON.stringify(featureIn(agent.drafts, "parent"))).toBe(whole);
    const unnamed = yield* agent.refusal("cad_edit", {
      revision: 2,
      edits: [
        {
          action: "update",
          featureId: "parent",
          changes: { constraints: [{ constraintType: "FIX" }] },
        },
      ],
    });
    expect(unnamed).toContain("Every item in constraints needs its entityId.");
  }),
);

live("keeps hidden fields of list items when one is removed or edited", () =>
  Effect.gen(function* () {
    const row = (name: string) => ({
      btType: "BTMArrayParameterItem-1843",
      nodeId: `node-${name}`,
      parameters: [
        {
          btType: "BTMParameterString-149",
          parameterId: "column",
          value: name,
          nodeId: `c-${name}`,
        },
        { btType: "BTMParameterString-149", parameterId: "value", value: "", nodeId: `v-${name}` },
      ],
    });
    const rows = [row("a"), row("b"), row("c")];
    const agent = yield* connect([
      {
        featureId: "table",
        featureType: "custom",
        namespace: "custom",
        name: "Table",
        parameters: [{ btType: "BTMParameterArray-2025", parameterId: "rows", items: rows }],
      },
    ]);
    const itemsNow = () => inputsOf(featureIn(agent.drafts, "table").parameters).get("rows")?.items;
    const { feature } = yield* agent.call("cad_read", { featureId: "table" });
    const shown = feature?.parameters?.[0]?.items as ReadonlyArray<{
      parameters: ReadonlyArray<object>;
    }>;
    const [first, second, third] = shown;
    const edited = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        update("table", {
          parameterId: "rows",
          items: [
            {
              ...first,
              parameters: [{ ...first?.parameters[0], value: "A" }, first?.parameters[1]],
            },
            second,
            third,
          ],
        }),
      ],
    });
    expect(edited.changes).toEqual(['Edited "Table" rows[0].column: a -> A']);
    expect(JSON.stringify(itemsNow())).toBe(
      JSON.stringify(rows).replace('"value":"a"', '"value":"A"'),
    );
    yield* agent.call("cad_edit", {
      revision: 2,
      edits: [update("table", { parameterId: "rows", items: [second, third] })],
    });
    expect(itemsNow()).toEqual(rows.slice(1));
    // As many items as before, but "b" is still there, so the new one must not take after it.
    const added = { btType: "BTMArrayParameterItem-1843", parameters: [first?.parameters[0]] };
    yield* agent.call("cad_edit", {
      revision: 3,
      edits: [update("table", { parameterId: "rows", items: [added, second] })],
    });
    expect(itemsNow()).toEqual([added, rows[1]]);
  }),
);

live("keeps apart list items that look alike, and problems whose item moved", () =>
  Effect.gen(function* () {
    const row = (nodeId: string, column: string, target: string) => ({
      btType: "BTMArrayParameterItem-1843",
      nodeId,
      parameters: [
        { btType: "BTMParameterString-149", parameterId: "column", value: column },
        query("pick", `query=qCreatedBy(makeId("${target}"), EntityType.FACE);`),
      ],
    });
    const rows = [row("1", "a", "Top"), row("2", "a", "Top"), row("3", "b", "Gone")];
    const agent = yield* connect([
      {
        featureId: "table",
        featureType: "custom",
        namespace: "custom",
        name: "Table",
        parameters: [{ btType: "BTMParameterArray-2025", parameterId: "rows", items: rows }],
      },
    ]);
    const { feature } = yield* agent.call("cad_read", { featureId: "table" });
    const [first, twin, last] = (feature?.parameters?.[0]?.items ?? []) as ReadonlyArray<{
      parameters: ReadonlyArray<object>;
    }>;
    const renamed = { ...last, parameters: [{ ...last?.parameters[0], value: "B" }] };
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update("table", { parameterId: "rows", items: [first, twin, renamed] })],
    });
    expect(inputsOf(featureIn(agent.drafts, "table").parameters).get("rows")?.items).toMatchObject([
      { nodeId: "1" },
      { nodeId: "2" },
      { nodeId: "3" },
    ]);
    // The last item's reference was already broken. Moving up a place does not make that news.
    const { problems } = yield* agent.call("cad_edit", {
      revision: 2,
      edits: [update("table", { parameterId: "rows", items: [twin, last] })],
    });
    expect(problems).toEqual([]);
    // A second item with the same broken reference is news. Which of the two is new cannot be told.
    const again = yield* agent.call("cad_edit", {
      revision: 3,
      edits: [update("table", { parameterId: "rows", items: [twin, last, last] })],
    });
    expect(again.problems.map(({ input }) => input)).toEqual(["rows[1].pick", "rows[2].pick"]);
  }),
);

live("keeps what an edited look-alike hides, and gives a copy nothing of it", () =>
  Effect.gen(function* () {
    const row = (nodeId: string) => ({
      btType: "BTMArrayParameterItem-1843",
      nodeId,
      parameters: [{ btType: "BTMParameterString-149", parameterId: "column", value: "a" }],
    });
    const agent = yield* connect([
      {
        featureId: "table",
        featureType: "custom",
        namespace: "custom",
        name: "Table",
        parameters: [
          { btType: "BTMParameterArray-2025", parameterId: "rows", items: [row("1"), row("2")] },
        ],
      },
    ]);
    const { nodeId: _hidden, ...shown } = row("1");
    const renamed = { ...shown, parameters: [{ ...shown.parameters[0], value: "z" }] };
    const nodeIds = () =>
      (
        (inputsOf(featureIn(agent.drafts, "table").parameters).get("rows")?.items ??
          []) as ReadonlyArray<{
          nodeId?: string;
        }>
      ).map(({ nodeId }) => nodeId);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update("table", { parameterId: "rows", items: [shown, renamed] })],
    });
    expect(nodeIds()).toEqual(["1", "2"]);
    yield* agent.call("cad_edit", {
      revision: 2,
      edits: [update("table", { parameterId: "rows", items: [shown, shown, renamed] })],
    });
    expect(nodeIds()).toEqual(["1", undefined, "2"]);
  }),
);

live("refuses to copy a value it did not show", () =>
  Effect.gen(function* () {
    const spline = {
      btType: "BTMSketchCurveSegment-155",
      entityId: "spline",
      points: Array.from({ length: 6_000 }, (_, point) => point),
    };
    const agent = yield* connect([{ ...bracket.features[2], entities: [spline] }]);
    const { feature } = yield* agent.call("cad_read", { featureId: ids.baseSketch });
    const message = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature: { ...feature, featureId: "copy" } }],
    });
    expect(message).toContain("left out for its length");
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("finds every compressed pick in a query that combines several", () =>
  Effect.gen(function* () {
    const both = [plateIds.plate, plateIds.slot].map((id) => packedPick(id, "opExtrude"));
    const agent = yield* connect(plate);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        update(plateIds.edges, query("entities", `query=qUnion([${both.join(",")}]);`)),
        { action: "delete", featureId: plateIds.slot },
      ],
    });
    const { problems } = yield* agent.call("cad_check");
    expect(problems.map(({ feature }) => feature)).toContain("Slot edges");
  }),
);

live("bounds a feature whose input is longer than a page", () =>
  Effect.gen(function* () {
    const items = Array.from({ length: 1000 }, (_, item) => quantity(`size${item}`, "1 mm"));
    const agent = yield* connect([
      {
        featureId: "many",
        featureType: "custom",
        namespace: "custom",
        name: "Many",
        ...Object.fromEntries(
          Array.from({ length: 10 }, (_, field) => [`field${field}`, "x".repeat(15_900)]),
        ),
        parameters: [{ btType: "BTMParameterArray-2025", parameterId: "rows", items }],
      },
    ]);
    const page = yield* agent.call("cad_read", { featureId: "many" });
    expect(JSON.stringify(page).length).toBeLessThan(5_000);
    expect(page.feature?.parameters?.[0]).toMatchObject({
      parameterId: "rows",
      notShown: expect.stringContaining("too long to show"),
    });
    const whole = JSON.stringify(featureIn(agent.drafts, "many"));
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "update", featureId: "many", changes: page.feature }],
    });
    expect(JSON.stringify(featureIn(agent.drafts, "many"))).toBe(whole);
  }),
);

live("finds references to suppressed and later features inside picks too", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const suppress = (featureId: string) => ({
      action: "update",
      featureId,
      changes: { suppressed: true },
    });
    const first = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [suppress(ids.baseSketch), suppress(ids.boss)],
    });
    // "Base" names its sketch outright. "Bore point" has the boss only inside a compressed pick.
    expect(first.problems.map(({ feature, problem }) => [feature, problem])).toEqual(
      expect.arrayContaining([
        ["Base", 'It refers to "Base sketch", which is suppressed.'],
        ["Bore point", 'It refers to "Boss", which is suppressed.'],
      ]),
    );
    const point = bracket.features.find(({ featureId }) => featureId === ids.borePoint);
    const early = yield* agent.call("cad_edit", {
      revision: 2,
      edits: [
        {
          action: "add",
          feature: { ...point, featureId: "early", name: "Early point" },
          afterFeatureId: ids.base,
        },
      ],
    });
    expect(early.problems).toContainEqual(
      expect.objectContaining({
        feature: "Early point",
        input: "sketchPlane",
        problem: 'It refers to "Boss", which is not built before it.',
      }),
    );
  }),
);

live("refuses an unknown standard feature before saving any edit and suggests the right type", () =>
  Effect.gen(function* () {
    const agent = yield* connect([]);
    const bodies = query("entities", "query=qEverything(EntityType.BODY);");
    const reflected = {
      action: "add",
      feature: {
        featureId: "pair",
        featureType: "mirror",
        name: "Pair of blocks",
        parameters: [
          bodies,
          query("mirrorPlane", 'query=qCreatedBy(makeId("Right"), EntityType.FACE);'),
        ],
      },
    };
    const remove = {
      featureId: "trim",
      featureType: "deletePart",
      name: "Remove spare",
      parameters: [bodies],
    };
    const message = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [reflected, { action: "add", feature: remove }],
    });
    expect(message).toContain("Remove spare");
    expect(message).toContain("deletePart");
    expect(message).toContain("deleteBodies");
    expect(message).toContain("deleteFace");
    expect(message).toContain("nothing was saved");
    expect(agent.drafts.get(mine)).toMatchObject({ revision: 1, workingFeatures: [] });

    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [reflected, { action: "add", feature: { ...remove, featureType: "deleteBodies" } }],
    });
    expect(
      yield* agent.refusal("cad_edit", {
        revision: 2,
        edits: [
          {
            action: "update",
            featureId: "trim",
            changes: { featureType: "deleteBodes", namespace: " " },
          },
        ],
      }),
    ).toContain("deleteBodies");
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("allows unlisted features imported here and custom features only in their namespace", () =>
  Effect.gen(function* () {
    const old = { featureId: "one", featureType: "legacyBlock", name: "Block", parameters: [] };
    const custom = {
      ...old,
      featureId: "plugin",
      featureType: "makeBlock",
      namespace: "parts::blocks",
    };
    const agent = yield* connect([old, custom]);
    expect(
      yield* agent.refusal("cad_edit", {
        revision: 1,
        edits: [{ action: "add", feature: { ...custom, featureId: "two", namespace: "" } }],
      }),
    ).toContain("makeBlock");
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        { action: "delete", featureId: "one" },
        { action: "add", feature: { ...old, featureId: "two" } },
        { action: "add", feature: { ...custom, featureId: "three", featureType: "otherBlock" } },
      ],
    });
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("refuses a misspelled parameter or enum but keeps inactive and imported inputs", () =>
  Effect.gen(function* () {
    const bodies = query("entities", "query=qEverything(EntityType.BODY);");
    const agent = yield* connect([
      {
        featureId: "remove",
        featureType: "deleteBodies",
        name: "Remove block",
        parameters: [bodies, query("oldSelector", "query=qNothing();")],
      },
    ]);
    const change = (parameter: object) => ({ revision: 1, edits: [update("remove", parameter)] });
    const refusal = yield* agent.refusal("cad_edit", change({ ...bodies, parameterId: "entites" }));
    expect(refusal).toContain("entites");
    expect(refusal).toContain("entities");
    const invalid = yield* agent.refusal("cad_edit", change(choice("compositePartOption", "DROP")));
    expect(invalid).toContain("DROP");
    expect(invalid).toContain("DISSOLVE");
    expect(agent.drafts.get(mine)?.revision).toBe(1);
    yield* agent.call("cad_edit", change({ ...bodies, parameterId: "nonCompositeEntities" }));
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("accepts standard wrappers and a shared feature version on a new part", () =>
  Effect.gen(function* () {
    const agent = yield* connect([]);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: adding(
        {
          featureId: "ball",
          featureType: "sphere",
          name: "Ball",
          parameters: [quantity("radius", "5 mm")],
        },
        {
          featureId: "duplicate",
          featureType: "transform",
          name: "Copy",
          parameters: [
            query("entities", 'query=qCreatedBy(makeId("ball"), EntityType.BODY);'),
            choice("transformType", "COPY"),
            {
              ...choice("asVersion", "V1634_ALIGNED_SECTION_BODY_MAP"),
              enumName: "FeatureScriptVersionNumber",
            },
          ],
        },
      ),
    });
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("accepts the standard fillet width independently of the sheet metal field", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const corner = bracket.features.find(({ featureType }) => featureType === "fillet")!;
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(corner.featureId, quantity("width", "3 mm"))],
    });
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("rejects an unknown nested type and keeps imported subfeatures editable", () =>
  Effect.gen(function* () {
    const child = {
      featureId: "support",
      featureType: "oldSupport",
      name: "Support",
      parameters: [],
    };
    const parent = { ...lengthVariable("pitch", "8 mm"), subFeatures: [child] };
    const agent = yield* connect([parent]);
    const message = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "update",
          featureId: parent.featureId,
          changes: { subFeatures: [{ ...child, featureType: "deletePart" }] },
        },
      ],
    });
    expect(message).toContain("deleteBodies");
    expect(message).toContain("Support");
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [update(parent.featureId, quantity("lengthValue", "9 mm"))],
    });
    expect(agent.drafts.get(mine)?.revision).toBe(2);
  }),
);

live("refuses inputs that are there but hold nothing, and a cut without a scope", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const { feature } = yield* agent.call("cad_read", { featureId: ids.boss });
    const withInputs = (
      ...changed: ReadonlyArray<{ readonly parameterId: string; readonly [key: string]: unknown }>
    ) => ({
      revision: 1,
      edits: [
        {
          action: "add",
          feature: {
            ...feature,
            featureId: "copy",
            parameters: [
              ...(feature?.parameters ?? []).filter(
                ({ parameterId }) => !changed.some((one) => one.parameterId === parameterId),
              ),
              ...changed,
            ],
          },
        },
      ],
    });
    const depth = { btType: "BTMParameterQuantity-147", parameterId: "depth" };
    const scope = { btType: "BTMParameterBoolean-144", parameterId: "defaultScope", value: false };
    expect(yield* agent.refusal("cad_edit", withInputs(depth))).toContain(
      "depth: Required input has no value.",
    );
    expect(
      yield* agent.refusal("cad_edit", withInputs({ ...depth, btType: "BTMParameterString-149" })),
    ).toContain("depth: The input is a BTMParameterString-149, not a BTMParameterQuantity-147.");
    expect(
      yield* agent.refusal(
        "cad_edit",
        withInputs({ ...depth, btType: "BTMParameterQuantity", expression: null }),
      ),
    ).toContain("depth: The input is a BTMParameterQuantity, not a BTMParameterQuantity-147.");
    expect(
      yield* agent.refusal(
        "cad_edit",
        withInputs({ btType: "BTMParameterQueryList-148", parameterId: "entities", queries: [] }),
      ),
    ).toContain("entities: Nothing is selected.");
    // The choice is right, but Onshape refuses the feature over the enum's name.
    const wrongName = yield* agent.refusal(
      "cad_edit",
      withInputs({
        btType: "BTMParameterEnum-145",
        parameterId: "endBound",
        enumName: "EndBoundingType",
        value: "BLIND",
      }),
    );
    expect(wrongName).toContain('endBound: enumName is "EndBoundingType", not "BoundingType".');
    expect(wrongName).toContain('"enumName":"BoundingType"');
    const entities = { btType: "BTMParameterQueryList-148", parameterId: "entities" };
    const individual = { btType: "BTMIndividualQuery-138" };
    for (const [pick, reason] of [
      [{ ...individual, queryString: "" }, "Nothing is selected."],
      [{ ...individual, deterministicIds: [] }, "Nothing is selected."],
      [{ queryString: "query=qEverything();" }, "Every query needs a btType."],
      ["x", "Every query needs a btType."],
    ])
      expect(
        yield* agent.refusal("cad_edit", withInputs({ ...entities, queries: [pick] })),
      ).toContain(`entities: ${reason}`);
    const profile = { btType: "BTMArrayParameterItem-1843", parameters: [] };
    const loft = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "add",
          feature: {
            featureId: "loft",
            featureType: "loft",
            name: "Loft",
            parameters: [
              {
                btType: "BTMParameterArray-2025",
                parameterId: "sheetProfilesArray",
                items: [profile, profile],
              },
            ],
          },
        },
      ],
    });
    expect(loft).toContain(
      "sheetProfilesArray[1].sheetProfileEntities: Required input is missing.",
    );
    // What the refusal says to write is accepted as a list, and leads on to the next thing missing.
    expect(loft).not.toContain("sheetProfilesArray: ");
    const noList = yield* agent.refusal("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "add",
          feature: { featureId: "loft", featureType: "loft", name: "Loft", parameters: [] },
        },
      ],
    });
    expect(noList).toContain('"items":[{"btType":"BTMArrayParameterItem-1843","parameters":[]}]');
    for (const item of [{ parameters: [] }, "x"])
      expect(
        yield* agent.refusal("cad_edit", {
          revision: 1,
          edits: [
            {
              action: "add",
              feature: {
                featureId: "loft",
                featureType: "loft",
                name: "Loft",
                parameters: [
                  {
                    btType: "BTMParameterArray-2025",
                    parameterId: "sheetProfilesArray",
                    items: [item],
                  },
                ],
              },
            },
          ],
        }),
      ).toContain("sheetProfilesArray: Every item must be a BTMArrayParameterItem-1843.");
    expect(yield* agent.refusal("cad_edit", withInputs(scope))).toContain(
      "booleanScope: Required input is missing.",
    );
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("appends after the feature that is last at that point of the call", () =>
  Effect.gen(function* () {
    const sketch = (featureId: string) => ({
      featureId,
      featureType: "newSketch",
      name: featureId,
      parameters: [query("sketchPlane", 'query=qCreatedBy(makeId("Top"), EntityType.FACE);')],
    });
    const agent = yield* connect([sketch("a"), sketch("b"), sketch("c")]);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        { action: "add", feature: sketch("x"), afterFeatureId: "a" },
        { action: "delete", featureId: "c" },
        { action: "add", feature: sketch("y") },
        { action: "add", feature: sketch("z"), afterFeatureId: "Origin" },
      ],
    });
    expect(agent.drafts.get(mine)?.workingFeatures.map(({ featureId }) => featureId)).toEqual([
      "z",
      "a",
      "x",
      "b",
      "y",
    ]);
  }),
);

live("lists only later users, up to where a variable is set again", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    const variable = bracket.features.find(({ featureId }) => featureId === ids.thickness);
    yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        {
          action: "add",
          feature: { ...variable, featureId: "again" },
          afterFeatureId: ids.base,
        },
      ],
    });
    const usersOf = (featureId: string) =>
      Effect.map(agent.call("cad_read", { featureId }), ({ usedBy }) => usedBy);
    expect(yield* usersOf(ids.thickness)).toEqual([`"Base" (${ids.base})`]);
    expect(yield* usersOf("again")).toEqual([`"Boss" (${ids.boss})`, `"Drill" (${ids.drill})`]);
  }),
);

live("does not report another revision's changes as its own", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features);
    // The user's edit lands between the agent's save and the check that follows it.
    agent.copies.afterAgentSaves(
      agent.copies.editAsUser(mine, [
        { _tag: "delete-feature", featureId: OnshapeFeatureId.make(ids.bore) },
      ]),
    );
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "delete", featureId: ids.boss }],
    });
    expect(saved).toMatchObject({ revision: 2, changes: [], problems: [] });
    expect(saved.warning).toContain("Saved, but");
  }),
);

const text = (parameterId: string, value: string) => ({
  btType: "BTMParameterString-149",
  parameterId,
  value,
});
const choice = (parameterId: string, value: string) => ({
  btType: "BTMParameterEnum-145",
  parameterId,
  value,
});
/** A sketch the way an agent writes one. Its points are in millimeters. */
const drawing = (
  featureId: string,
  points: Readonly<Record<string, readonly [number, number]>>,
  constraints: ReadonlyArray<object> = [],
  plane = "Top",
) => ({
  featureId,
  featureType: "newSketch",
  name: featureId,
  parameters: [query("sketchPlane", `query=qCreatedBy(makeId("${plane}"), EntityType.FACE);`)],
  entities: Object.entries(points).map(([entityId, [x, y]]) => ({
    btType: "BTMSketchCurve-4",
    entityId,
    centerId: `${entityId}.center`,
    geometry: {
      btType: "BTCurveGeometryCircle-115",
      radius: 0.005,
      xCenter: x / 1000,
      yCenter: y / 1000,
      xDir: 1,
      yDir: 0,
    },
  })),
  constraints,
});
const dimension = (
  entityId: string,
  from: string,
  to: string,
  direction: "HORIZONTAL" | "VERTICAL",
  alignment: string | null,
  length: string,
) => ({
  btType: "BTMSketchConstraint-2",
  entityId,
  constraintType: "DISTANCE",
  parameters: [
    ...[from, to].map((end, index) =>
      end.startsWith("query=")
        ? query(index === 0 ? "externalFirst" : "externalSecond", end)
        : text(index === 0 ? "localFirst" : "localSecond", end),
    ),
    choice("direction", direction),
    ...(alignment === null ? [] : [choice("alignment", alignment)]),
    quantity("length", length),
  ],
});
const originPoint = 'query=qCreatedBy(makeId("Origin"), EntityType.VERTEX);';
live("cad_edit warns when both signed distances put opposite centres on the same side", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const across = (id: string, length: string, x = -20) =>
      drawing(id, { a: [x, 10], b: [20, 30] }, [
        dimension("first", originPoint, "a.center", "HORIZONTAL", "ALIGNED", length),
        dimension("second", originPoint, "b.center", "HORIZONTAL", "ALIGNED", "20 mm"),
      ]);
    const answer = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        lengthVariable("gap", "2 cm"),
        across("bracket", "#gap"),
        across("together", "20 mm", 20),
        across("unknown", "abs(-20) * mm"),
        drawing("flange", { a: [10, -20], b: [30, 20] }, [
          dimension("first", "a.center", originPoint, "VERTICAL", "ALIGNED", "20 mm"),
          dimension("second", "b.center", originPoint, "VERTICAL", "ALIGNED", "#gap"),
        ]),
        drawing("correct", { a: [10, -20], b: [30, 20] }, [
          dimension("first", "a.center", originPoint, "VERTICAL", "ALIGNED", "20 mm"),
          dimension("second", originPoint, "b.center", "VERTICAL", "ALIGNED", "#gap"),
        ]),
      ].map((feature) => ({ action: "add", feature })),
    });
    expect(answer.revision).toBe(2);
    expect(answer.warning).toBe(
      "In bracket, the horizontal dimensions put a.center and b.center on the same side of the origin. To keep a.center on the left, put it first and the origin second in its positive ALIGNED distance. " +
        "In flange, the vertical dimensions put b.center and a.center on the same side of the origin. To keep b.center above, put the origin first and it second in its positive ALIGNED distance.",
    );
    const next = yield* agent.call("cad_edit", {
      revision: 2,
      edits: [update(plateIds.plate, quantity("depth", "4 mm"))],
    });
    expect(next.warning).toBeUndefined();
  }),
);

const pointOf = (sketch: string, point: string) =>
  `query=sketchEntityQuery(makeId("${sketch}"), EntityType.VERTEX, "${point}");`;
const onlyPointOf = (sketch: string) =>
  `query=qBodyType(qCreatedBy(makeId("${sketch}"), EntityType.VERTEX), BodyType.POINT);`;
const lengthVariable = (name: string, expression: string) => ({
  featureId: `variable-${name}`,
  featureType: "assignVariable",
  name: `#${name}`,
  parameters: [
    choice("mode", "ASSIGNED"),
    choice("variableType", "LENGTH"),
    text("name", name),
    quantity("lengthValue", expression),
  ],
});

// Sketch diameters keep their units even when the old formula is unreadable.
// Angles use a separate parameter, and replacing one broken outline size
// must not discard the formula of another.
live("steps repair centerline and ellipse dimensions with fractional inputs", () =>
  Effect.gen(function* () {
    const kinds = ["CENTERLINE_DIMENSION", "MAJOR_DIAMETER", "MINOR_DIAMETER"];
    const agent = yield* connect([
      {
        ...plateSketch,
        featureId: "s1",
        constraints: kinds.map((constraintType, i) => ({
          ...plateSketch.constraints[0],
          entityId: "dim" + i,
          constraintType,
          parameters: [text("localFirst", "bottom"), quantity("length", "1/2 in")],
        })),
      },
    ]);
    yield* agent.call("cad_edit", {
      revision: 1,
      steps: kinds.map((_, i) => `set s1 dim${i} 20`).join("\n"),
    });
    expect(featureIn(agent.drafts, "s1").constraints).toMatchObject(
      kinds.map((constraintType) => ({
        constraintType,
        parameters: [{}, { expression: "20 mm" }],
      })),
    );
  }),
);

live("steps identify sketch angles without writing millimeters", () =>
  Effect.gen(function* () {
    const agent = yield* connect([
      {
        ...plateSketch,
        featureId: "s1",
        constraints: [
          {
            ...plateSketch.constraints[0],
            entityId: "a1",
            constraintType: "ANGLE",
            parameters: [
              text("localFirst", "bottom"),
              text("localSecond", "right"),
              quantity("angle", "90 deg"),
            ],
          },
        ],
      },
    ]);
    expect(yield* agent.refusal("cad_edit", { revision: 1, steps: "set s1 a1 45" })).toMatch(
      /s1\.a1.*90 deg.*update.*45 deg/,
    );
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("steps repair a broken outline size after deleting its variable", () =>
  Effect.gen(function* () {
    const { call, refusal, revision } = yield* emptyPart();
    const first = yield* call("cad_edit", {
      revision,
      steps: "#width = 60\nsketch s1 on Top\n  rect r 0,0 #width x 30\nextrude plate s1 6",
    });
    expect(
      yield* refusal("cad_edit", {
        revision: first.revision,
        steps: "delete var_width\nset s1 r.height 20",
      }),
    ).toContain("Nothing was saved");
    const fixed = yield* call("cad_edit", {
      revision: first.revision,
      steps: "delete var_width\nset s1 r.width 40",
    });
    expect(fixed.problems).toEqual([]);
    expect((yield* call("cad_check")).parts).toEqual([expect.stringContaining("40 x 30 x 6 mm")]);
  }),
);

// A dimension can need repair precisely because its old value is unreadable.
// Conversely an old edit may have put mm in an angle or a count.
live("steps repair declared lengths even when the old value cannot be calculated", () =>
  Effect.gen(function* () {
    const depths = [
      "1/2 in",
      "1 1/2 in",
      "#span / #count",
      "#missing",
      "max(#span, 10 mm)",
      "10",
      "#width",
    ];
    const agent = yield* connect([
      lengthVariable("width", "12 mm"),
      {
        ...plateSketch,
        constraints: [
          {
            ...plateSketch.constraints[0],
            entityId: "dim",
            parameters: [text("localFirst", "bottom"), quantity("length", "#missing")],
          },
        ],
      },
      ...depths.map((expression, i) => ({
        ...plate[1],
        featureId: "p" + i,
        parameters: [...plate[1]!.parameters.slice(0, -1), quantity("depth", expression)],
      })),
    ]);
    yield* agent.call("cad_edit", {
      revision: 1,
      steps: [
        "delete variable-width",
        ...depths.map((_, i) => `set p${i} depth 20`),
        `set ${plateIds.outline} dim 60`,
      ].join("\n"),
    });
    expect(featureIn(agent.drafts, plateIds.outline).constraints).toMatchObject([
      { parameters: [{}, { expression: "60 mm" }] },
    ]);
    for (const i of depths.keys())
      expect(featureIn(agent.drafts, "p" + i).parameters).toContainEqual(
        expect.objectContaining({ parameterId: "depth", expression: "20 mm" }),
      );
  }),
);

live("steps use declared angles and integer flags ahead of misleading mm", () =>
  Effect.gen(function* () {
    const agent = yield* connect([
      {
        featureId: "bevel",
        featureType: "chamfer",
        name: "Bevel",
        parameters: [quantity("angle", "45 mm")],
      },
      { ...unbuilt("dial"), parameters: [{ ...quantity("ticks", "4 mm"), isInteger: true }] },
    ]);
    for (const [key, input, old] of [
      ["dial", "ticks", "4 mm"],
      ["bevel", "angle", "45 mm"],
    ] as const) {
      const why = yield* agent.refusal("cad_edit", {
        revision: 1,
        steps: `set ${key} ${input} 20`,
      });
      expect(why).toContain(`${key}.${input}`);
      expect(why).toContain(old);
      expect(why).toContain("update");
      expect(why).toContain(input === "angle" ? "deg" : "integer");
    }
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("steps infer custom lengths with counts but ignore a matching standard feature name", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [
        {
          ...unbuilt("custom"),
          featureType: "extrude",
          parameters: [quantity("size", "#span / #count"), quantity("depth", "90 deg")],
        },
      ],
      [
        {
          ...sizes,
          variables: [...sizes.variables, { ...size("count", "4"), type: "NUMBER", value: "4" }],
        },
      ],
    );
    yield* agent.call("cad_edit", { revision: 1, steps: "set custom size 25" });
    const why = yield* agent.refusal("cad_edit", { revision: 2, steps: "set custom depth 25" });
    expect(why).toMatch(/custom\.depth.*90 deg.*update/);
    expect(featureIn(agent.drafts, "custom").parameters).toMatchObject([
      { expression: "25 mm" },
      { expression: "90 deg" },
    ]);
  }),
);

live("steps explain units for shared expressions without changing the table", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [],
      [
        {
          ...sizes,
          variables: [
            ...sizes.variables,
            size("pitch", "10 mm"),
            { ...size("tilt", "30 deg"), type: "ANGLE", value: "30 deg" },
            { ...size("count", "3"), type: "NUMBER", value: "3" },
          ],
        },
      ],
    );
    const why = (steps: string) => agent.refusal("cad_edit", { revision: 1, steps });
    expect(yield* why("#pitch = #span - 3")).toMatch(/set_variable.*#span - 3 mm/);
    expect(yield* why("#pitch = 1/2 in")).toMatch(/set_variable.*(?:12\.7 mm|0\.5 in|length unit)/);
    expect(yield* why("#tilt = 45")).toMatch(/set_variable.*deg/);
    expect(yield* why("#count = 4")).toMatch(/set_variable.*unitless/);
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

// A step interprets a bare number as mm. That would corrupt angles,
// counts and unitless ratios, which have the same Onshape parameter type.
for (const [which, expression, value] of [
  ["angle", "90 deg", "PI"],
  ["instanceCount", "2", "45"],
  ["ratio", "0.25", "3"],
] as const)
  live(`steps refuse to write a length into ${which}`, () =>
    Effect.gen(function* () {
      const agent = yield* connect([
        {
          ...unbuilt("dial"),
          parameters: [{ ...quantity(which, expression), isInteger: which === "instanceCount" }],
        },
      ]);
      const why = yield* agent.refusal("cad_edit", {
        revision: 1,
        steps: `set dial ${which} ${value}`,
      });
      expect(why).toContain(which);
      expect(why).toMatch(/length/);
      expect(agent.drafts.get(mine)?.revision).toBe(1);
    }),
  );

live("steps reject an infinite divisor and keep PI in a dependent length", () =>
  Effect.gen(function* () {
    const agent = yield* connect([lengthVariable("w", "40 mm")]);
    expect(yield* agent.refusal("cad_edit", { revision: 1, steps: "#r = #w + 5/(3/0)" })).toMatch(
      /length/,
    );
    yield* agent.call("cad_edit", { revision: 1, steps: "#r = #w / PI" });
    expect(featureIn(agent.drafts, "var_r").parameters).toContainEqual(
      expect.objectContaining({ parameterId: "lengthValue", expression: "#w / PI" }),
    );
  }),
);

live("steps suggest a usable length edit when two editable tables share a name", () =>
  Effect.gen(function* () {
    const target = "d".repeat(24);
    const agent = yield* connect(
      [],
      [
        { ...sizes, whole: [...sizes.variables, size("pitch", "9 mm")] },
        {
          variableStudioReference: { referenceElementId: target },
          variables: [size("pitch", "5 mm")],
        },
      ],
    );
    const advice = yield* agent.refusal("cad_edit", { revision: 1, steps: "#pitch = 12" });
    const edit = setSpan("12 mm", { table: target, name: "pitch" });
    expect(advice).toContain(JSON.stringify(edit));
    const saved = yield* agent.call("cad_edit", { revision: 1, edits: [edit] });
    expect(agent.drafts.get(mine)?.variableChanges).toEqual([
      { elementId: target, name: "pitch", expression: "12 mm" },
    ]);
    yield* agent.call("cad_edit", {
      revision: saved.revision,
      steps: "sketch face on Top\n  circle c #pitch,0 d 5",
    });
    expect(featureIn(agent.drafts, "face").entities).toMatchObject([
      { geometry: { xCenter: expect.closeTo(0.012, 9) } },
    ]);
  }),
);

live("steps use PI as a unitless divisor in a circle diameter", () =>
  Effect.gen(function* () {
    const agent = yield* connect([]);
    yield* agent.call("cad_edit", {
      revision: 1,
      steps: "sketch rim on Top\n  circle edge 0,0 d 75/PI",
    });
    expect(featureIn(agent.drafts, "rim").entities).toMatchObject([
      { geometry: { radius: expect.closeTo(0.075 / (2 * Math.PI), 9) } },
    ]);
  }),
);

// Step lengths must keep their units, follow upstream edits and respect feature order.
// An unsupported function can use its synced value only until an input changes.
live("steps draw with calculated sizes even after a shared input changes", () =>
  Effect.gen(function* () {
    const variables = [
      size("span", "50 mm"),
      { ...size("count", "2"), type: "NUMBER", value: "2.0" },
      { ...size("reach", "sqrt((#span / #count) ^ 2 - (15 mm) ^ 2)"), value: "0.02 meter" },
      { ...size("limit", "max(#reach, 10 mm)"), value: "0.02 meter" },
    ];
    const agent = yield* connect([], [{ ...sizes, variables }]);
    const draw = (id: string, name: string) => `sketch ${id} on Top\n  circle c #${name},0 d 5`;
    const first = yield* agent.call("cad_edit", { revision: 1, steps: draw("start", "limit") });
    const changed = yield* agent.call("cad_edit", {
      revision: first.revision,
      edits: [setSpan("78 mm")],
    });
    const refusal = yield* agent.refusal("cad_edit", {
      revision: changed.revision,
      steps: draw("stale", "limit"),
    });
    expect(refusal).toMatch(/#limit.*cannot.*calculat/i);
    expect(refusal).toContain("#reach");
    expect(
      yield* agent.refusal("cad_edit", {
        revision: changed.revision,
        steps: "#limit = 12",
      }),
    ).toMatch(/Variable Studio.*set_variable/);
    const saved = yield* agent.call("cad_edit", {
      revision: changed.revision,
      steps: draw("after", "reach"),
    });
    expect(saved.revision).toBe(changed.revision + 1);
    for (const [id, x] of [
      ["start", 0.02],
      ["after", 0.036],
    ] as const) {
      expect(featureIn(agent.drafts, id).entities).toMatchObject([
        { geometry: { xCenter: expect.closeTo(x, 9) } },
      ]);
    }
  }),
);

// A same-named editable row can be absent from this part. Unqualified
// set_variable would edit it instead of the read-only row the part sees.
live("steps recommend only the visible size's editable studio", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [],
      [
        { ...sizes, whole: [...sizes.variables, size("pitch", "9 mm")] },
        { ...standards, variables: [size("pitch", "1/2 in")] },
      ],
    );
    const rejected = (steps: string) => agent.refusal("cad_edit", { revision: 1, steps });
    const fixed = yield* rejected("#pitch = 12");
    expect(fixed).toMatch(/#pitch.*read.only/i);
    expect(fixed).not.toContain("set_variable");
    expect(yield* rejected("#span = 12")).toMatch(/#span.*Sizes.*set_variable.*table.*a{24}/);
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("steps explain a self reference before a later assignment to the same name", () =>
  Effect.gen(function* () {
    const agent = yield* connect([
      { ...lengthVariable("gap", "7 mm"), featureId: "first" },
      { ...lengthVariable("gap", "8 mm"), featureId: "later" },
    ]);
    const why = yield* agent.refusal("cad_edit", {
      revision: 1,
      steps: "set first lengthValue #gap / 2",
    });
    expect(why).toMatch(/#gap.*feature first.*this assignment/i);
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

live("steps explain unavailable sizes and suggest visible lengths with scope", () =>
  Effect.gen(function* () {
    const agent = yield* connect(
      [lengthVariable("gap", "7 mm"), lengthVariable("rail", "9 mm")],
      [{ ...sizes, whole: [...sizes.variables, size("hidden", "4 mm")] }],
    );
    const rejected = (steps: string) => agent.refusal("cad_edit", { revision: 1, steps });
    const miss = yield* rejected("#other = #spna");
    expect(miss).toMatch(/#span.*80 mm.*Sizes/);
    expect(yield* rejected("#other = #gapp")).toMatch(/#gap.*7 mm.*variable-gap/);
    expect(yield* rejected("#other = #hidden")).toMatch(/#hidden.*Sizes.*not in this part/i);
    expect(yield* rejected("#gap = #rail")).toMatch(/#rail.*variable-rail.*after this step/i);
    expect(yield* rejected("#gap = #gap / 2")).toMatch(/#gap.*variable-gap.*this assignment/i);
    expect(agent.drafts.get(mine)?.revision).toBe(1);
  }),
);

// A division by zero can disappear inside a second division. A changed
// formula must neither use the old value nor place a point at a finite residue.
live("steps reject nonfinite intermediate values after an edit", () =>
  Effect.gen(function* () {
    const variables = [
      size("span", "50 mm"),
      size("pitch", "10 mm"),
      size("offset", "5 mm + #span / ceil(#span / #pitch)"),
    ];
    const agent = yield* connect([], [{ ...sizes, variables }]);
    const { revision } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [setSpan("0 mm", { name: "pitch" })],
    });
    expect(
      yield* agent.refusal("cad_edit", {
        revision,
        steps: "sketch face on Top\n  circle c #offset,0 d 5",
      }),
    ).toMatch(/#offset.*cannot calculate/);
    expect(agent.drafts.get(mine)?.revision).toBe(revision);
  }),
);

// A local assignment may use the table's count, then shadow it. Keep
// earlier lengths intact, and never interpret a count itself as a length.
live("steps carry counts through ordered feature assignments", () =>
  Effect.gen(function* () {
    const variables = [
      size("span", "50 mm"),
      { ...size("count", "2"), type: "NUMBER", value: "2.0" },
    ];
    const agent = yield* connect(
      [
        lengthVariable("pitch", "#span / #count"),
        {
          ...lengthVariable("count", ""),
          parameters: [
            choice("mode", "ASSIGNED"),
            choice("variableType", "NUMBER"),
            text("name", "count"),
            quantity("numberValue", "5"),
          ],
        },
        lengthVariable("next", "#span / #count"),
      ],
      [{ ...sizes, variables }],
    );
    const draw = (x: string) => `sketch face on Top\n  circle c #${x},#next d 5`;
    expect(yield* agent.refusal("cad_edit", { revision: 1, steps: draw("count") })).toMatch(
      /#count.*length/,
    );
    yield* agent.call("cad_edit", { revision: 1, steps: draw("pitch") });
    expect(featureIn(agent.drafts, "face").entities).toMatchObject([
      { geometry: { xCenter: expect.closeTo(0.025, 9), yCenter: expect.closeTo(0.01, 9) } },
    ]);
  }),
);

live("finds dimensions that would put a hole on the other side, and says how to turn them", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        lengthVariable("gap", "20 mm"),
        drawing("bearing", { hole: [50, 30] }),
        drawing("pockets", { a: [30, 20], b: [70, 45] }, [
          dimension(
            "fromNamed",
            pointOf("bearing", "hole.center"),
            "a.center",
            "HORIZONTAL",
            "ALIGNED",
            "#gap",
          ),
          dimension("fromOnly", onlyPointOf("bearing"), "a.center", "VERTICAL", "ALIGNED", "1 cm"),
          dimension(
            "toNamed",
            "b.center",
            pointOf("bearing", "hole.center"),
            "HORIZONTAL",
            "ALIGNED",
            "#gap / 2 + 10 mm",
          ),
          dimension("inside", "a.center", "b.center", "VERTICAL", "ANTI_ALIGNED", "25 mm"),
          dimension("fromOrigin", originPoint, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "30 mm"),
        ]),
      ].map((feature) => ({ action: "add", feature })),
    });
    expect(problems.map(({ input }) => input)).toEqual([
      "fromNamed.alignment",
      "fromOnly.alignment",
      "toNamed.alignment",
      "inside.alignment",
      "fromOrigin.alignment",
    ]);
    expect(problems[0]).toMatchObject({
      feature: "pockets",
      problem:
        "This dimension points the wrong way. Its second point is drawn 20 mm left of the first, but ALIGNED puts it 20 mm right of it, and Onshape follows the dimension.",
      fix: "Set alignment to ANTI_ALIGNED. If the dimension is right, move the drawn point.",
    });
    expect((yield* agent.call("cad_check")).problems).toEqual(problems);

    // Doing what the fix says clears all of them.
    const turned = yield* agent.call("cad_edit", {
      revision: 2,
      edits: [
        {
          action: "update",
          featureId: "pockets",
          changes: {
            constraints: problems.map(({ input, fix }) => ({
              entityId: input.split(".")[0],
              parameters: [
                { parameterId: "alignment", value: /to (\w+)/.exec(fix)?.[1] ?? "none" },
              ],
            })),
          },
        },
      ],
    });
    expect(turned.problems).toEqual([]);
  }),
);

const turnOrMove = (featureId: string, entityId: string, parameter: object) => ({
  action: "update",
  featureId,
  changes: { constraints: [{ entityId, parameters: [parameter] }] },
});
const add = (feature: object) => ({ action: "add", feature });
const nearBearing = pointOf("bearing", "hole.center");
const bearingAt = (x: string) =>
  drawing("bearing", { hole: [50, 30] }, [
    dimension("across", originPoint, "hole.center", "HORIZONTAL", "ALIGNED", x),
  ]);
const pocket = (constraint: object, plane?: string) =>
  drawing("pocket", { a: [30, 20], b: [50, 45] }, [constraint], plane);
const wrongWay = dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ALIGNED", "20 mm");

const constrain = (
  entityId: string,
  constraintType: string,
  ...parameters: ReadonlyArray<object>
) => ({
  btType: "BTMSketchConstraint-2",
  entityId,
  constraintType,
  parameters,
});
/** A 100 mm circle whose edge is held at the origin, so its size decides where its center is. */
const heldByItsEdge = (size: string) => {
  const sketch = drawing("bearing", { hole: [50, 0] }, [
    constrain(
      "edge",
      "COINCIDENT",
      text("localFirst", "hole"),
      query("externalSecond", originPoint),
    ),
    constrain(
      "level",
      "HORIZONTAL",
      text("localFirst", "hole.center"),
      query("externalSecond", originPoint),
    ),
    constrain("size", "DIAMETER", text("localFirst", "hole"), quantity("length", size)),
  ]);
  return {
    ...sketch,
    entities: sketch.entities.map((entity) => ({
      ...entity,
      geometry: { ...entity.geometry, radius: 0.05 },
    })),
  };
};
/** Each is right, or cannot be known to be wrong. The edits are saved one step after the other. */
const leftAlone: Readonly<Record<string, ReadonlyArray<ReadonlyArray<object>>>> = {
  "points the way it is drawn": [
    [
      add(bearingAt("50 mm")),
      add(pocket(dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "20 mm"))),
    ],
  ],
  "starts at the new point": [
    [
      add(bearingAt("50 mm")),
      add(pocket(dimension("gap", "a.center", nearBearing, "HORIZONTAL", "ALIGNED", "20 mm"))),
    ],
  ],
  "has a negative size": [
    [
      add(bearingAt("50 mm")),
      add(pocket(dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ALIGNED", "-20 mm"))),
    ],
  ],
  "is zero": [
    [
      add(bearingAt("50 mm")),
      add(pocket(dimension("gap", nearBearing, "b.center", "HORIZONTAL", "ALIGNED", "0 mm"))),
    ],
  ],
  "has a size nobody can work out here": [
    [
      add(bearingAt("50 mm")),
      add(
        pocket(
          dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ALIGNED", "max(20 mm, 1 mm)"),
        ),
      ),
    ],
  ],
  "has no alignment": [
    [
      add(bearingAt("50 mm")),
      add(pocket(dimension("gap", nearBearing, "a.center", "HORIZONTAL", null, "20 mm"))),
    ],
  ],
  "starts at one of two holes": [
    [
      add(drawing("twoHoles", { one: [50, 30], two: [80, 30] })),
      add(
        pocket(
          dimension("gap", onlyPointOf("twoHoles"), "a.center", "HORIZONTAL", "ALIGNED", "20 mm"),
        ),
      ),
    ],
  ],
  "starts on another plane": [[add(bearingAt("50 mm")), add(pocket(wrongWay, "Front"))]],
  "starts at a hole whose variable moved it past the pocket": [
    [add(lengthVariable("pos", "50 mm")), add(bearingAt("#pos"))],
    [
      {
        action: "update",
        featureId: "variable-pos",
        changes: { parameters: [{ parameterId: "lengthValue", expression: "10 mm" }] },
      },
      add(pocket(wrongWay)),
    ],
  ],
  "starts at a hole whose dimension moved it past the pocket": [
    [add(bearingAt("50 mm"))],
    [
      turnOrMove("bearing", "across", { parameterId: "length", expression: "10 mm" }),
      add(pocket(wrongWay)),
    ],
  ],
  "uses a variable that Onshape measures": [
    [
      add({
        ...lengthVariable("gap", "0 mm"),
        parameters: [
          choice("mode", "MEASURED"),
          text("name", "gap"),
          quantity("distance", "50 mm"),
          choice("componentSelector", "X"),
          quantity("xOffset", "30 mm"),
        ],
      }),
      add(
        drawing("hole", { a: [10, 20] }, [
          dimension("x", originPoint, "a.center", "HORIZONTAL", "ALIGNED", "40 mm - #gap"),
        ]),
      ),
    ],
  ],
  "is in a sketch on a mate connector, with an origin of its own": [
    [
      add({
        featureId: "connector",
        featureType: "mateConnector",
        name: "Connector",
        parameters: [
          choice("entityInferenceType", "PART_ORIGIN"),
          query("originQuery", 'query=qCreatedBy(makeId("Top"), EntityType.FACE);'),
        ],
      }),
      add({
        ...drawing("hole", { a: [-20, 20] }, [
          dimension("x", originPoint, "a.center", "HORIZONTAL", "ALIGNED", "20 mm"),
        ]),
        parameters: [
          query("sketchPlane", 'query=qCreatedBy(makeId("connector"), EntityType.FACE);'),
        ],
      }),
    ],
  ],
  "starts at a hole whose own size moved it past the pocket": [
    [add(heldByItsEdge("20 mm")), add(pocket(wrongWay))],
  ],
  "starts at a hole whose size is unknown": [
    [add(heldByItsEdge("max(20 mm, 1 mm)")), add(pocket(wrongWay))],
  ],
  "starts at a hole that is held elsewhere than it is drawn": [
    [
      add(
        drawing("bearing", { hole: [50, 30] }, [
          constrain(
            "held",
            "COINCIDENT",
            text("localFirst", "hole.center"),
            query("externalSecond", originPoint),
          ),
        ]),
      ),
      add(pocket(wrongWay)),
    ],
  ],
  "is in a sketch with a constraint that is not known here": [
    [
      add(bearingAt("50 mm")),
      add(
        drawing("pocket", { a: [30, 20], b: [50, 45] }, [
          constrain("tangent", "TANGENT", text("localFirst", "a"), text("localSecond", "b")),
          wrongWay,
        ]),
      ),
    ],
  ],
  "starts at a hole that is drawn a little beside its place": [
    [
      add(
        drawing("bearing", { hole: [500, 30] }, [
          dimension("across", originPoint, "hole.center", "HORIZONTAL", "ALIGNED", "504 mm"),
        ]),
      ),
      add(
        drawing("pocket", { a: [502, 20] }, [
          dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "2 mm"),
        ]),
      ),
    ],
  ],
  "is negative the other way round": [
    [
      add(
        drawing("hole", { a: [20, 20] }, [
          dimension("x", originPoint, "a.center", "HORIZONTAL", "ALIGNED", "-20 mm"),
        ]),
      ),
    ],
  ],
  ...Object.fromEntries(
    [
      "qBodyType(qEverything(EntityType.FACE), BodyType.MATE_CONNECTOR)",
      'qMateConnectorsOfParts(qOwnerBody(qCreatedBy(makeId("Top"), EntityType.FACE)))',
      `qCreatedBy(makeId( "${plateIds.loft}" ), EntityType.FACE)`,
    ].map((plane) => [
      `is in a sketch on ${plane}`,
      [
        [
          add({
            ...drawing("hole", { a: [-20, 20] }, [
              dimension("x", originPoint, "a.center", "HORIZONTAL", "ALIGNED", "20 mm"),
            ]),
            parameters: [query("sketchPlane", `query=${plane};`)],
          }),
        ],
      ],
    ]),
  ),
  "is beside a constraint on an edge nobody can name": [
    [
      add({
        ...drawing("hole", { a: [-20, 20] }, [
          constrain(
            "onEdge",
            "COINCIDENT",
            text("localFirst", "a.center"),
            query("externalSecond", "query=qUnknown();"),
          ),
          dimension("x", originPoint, "a.center", "HORIZONTAL", "ALIGNED", "20 mm"),
        ]),
        entities: [
          ...drawing("hole", { a: [-20, 20] }).entities,
          {
            btType: "BTMSketchCurveSegment-155",
            entityId: "",
            startParam: 0,
            endParam: 1,
            geometry: {
              btType: "BTCurveGeometryLine-117",
              pntX: -0.02,
              pntY: 0,
              dirX: 0,
              dirY: 1,
            },
          },
        ],
      }),
    ],
  ],
  "ends on an ellipse": [
    [
      add({
        ...drawing("arc", {}, [
          dimension("y", originPoint, "e.start", "VERTICAL", "ANTI_ALIGNED", "5 mm"),
        ]),
        entities: [
          {
            btType: "BTMSketchCurveSegment-155",
            entityId: "e",
            startParam: Math.PI / 2,
            endParam: Math.PI,
            geometry: {
              btType: "BTCurveGeometryEllipse-1189",
              radius: 0.02,
              minorRadius: 0.01,
              xCenter: 0,
              yCenter: -0.015,
              xDir: 1,
              yDir: 0,
            },
          },
        ],
      }),
    ],
  ],
};
for (const [name, steps] of Object.entries(leftAlone))
  live(`leaves a dimension alone that ${name}`, () =>
    Effect.gen(function* () {
      const agent = yield* connect(plate);
      let revision = 1;
      for (const edits of steps) {
        const saved = yield* agent.call("cad_edit", { revision, edits });
        expect(saved.problems.filter(({ input }) => input.endsWith(".alignment"))).toEqual([]);
        revision = saved.revision;
      }
    }),
  );

live("leaves a dimension alone that was turned to move its hole to the other side", () =>
  Effect.gen(function* () {
    const agent = yield* connect([bearingAt("50 mm")]);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [turnOrMove("bearing", "across", { parameterId: "alignment", value: "ANTI_ALIGNED" })],
    });
    expect(problems).toEqual([]);
  }),
);

live("leaves a dimension alone that Onshape solved before its hole moved past the pocket", () =>
  Effect.gen(function* () {
    const agent = yield* connect([
      bearingAt("50 mm"),
      pocket(dimension("gap", nearBearing, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "20 mm")),
    ]);
    const { geometry } = drawing("bearing", { hole: [10, 30] }).entities[0]!;
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        turnOrMove("bearing", "across", { parameterId: "length", expression: "10 mm" }),
        {
          action: "update",
          featureId: "bearing",
          changes: { entities: [{ entityId: "hole", geometry }] },
        },
        {
          action: "update",
          featureId: "pocket",
          changes: {
            constraints: [dimension("up", originPoint, "a.center", "VERTICAL", "ALIGNED", "20 mm")],
          },
        },
      ],
    });
    expect(problems).toEqual([]);
  }),
);

live("leaves a dimension alone that Onshape solved, when its sketch is added again", () =>
  Effect.gen(function* () {
    const turned = (id: string, hole: string) =>
      dimension(id, originPoint, `${hole}.center`, "HORIZONTAL", "ANTI_ALIGNED", "20 mm");
    const sent = turned("x", "a");
    // Onshape saves the reference without its query, and adds fields of its own.
    const stored = {
      ...sent,
      index: 4,
      helpParameters: [],
      hasOffsetData1: false,
      parameters: [
        {
          btType: "BTMParameterQueryList-148",
          parameterId: "externalFirst",
          queries: [
            { btType: "BTMIndividualQuery-138", queryString: "", deterministicIds: ["IB"] },
          ],
        },
        ...sent.parameters.slice(1),
      ],
    };
    const agent = yield* connect([drawing("before", { a: [20, 20] }, [stored])]);
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        { action: "delete", featureId: "before" },
        add(drawing("again", { b: [20, 20] }, [turned("y", "b")])),
      ],
    });
    expect(problems).toEqual([]);
  }),
);

live("finds a backwards dimension on the end of an extrude", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const onPlate = `query=qCapEntity(makeId("${plateIds.plate}"), CapType.END, EntityType.FACE);`;
    const { problems } = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        add({
          ...drawing("hole", { a: [20, 20] }, [
            dimension("x", originPoint, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "20 mm"),
          ]),
          parameters: [query("sketchPlane", onPlate)],
        }),
      ],
    });
    expect(problems.map(({ input }) => input)).toEqual(["x.alignment"]);
  }),
);

live("still answers when a saved sketch holds values it cannot read", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const deep = `${"(".repeat(4096)}30 mm${")".repeat(4096)}`;
    const odd = drawing("odd", { a: [30, 20] }, [
      dimension("x", originPoint, "a.center", "HORIZONTAL", "ANTI_ALIGNED", "30 mm"),
    ]);
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [
        add(bearingAt(deep)),
        add({
          ...odd,
          entities: odd.entities.map((entity) => ({
            ...entity,
            geometry: { ...entity.geometry, xCenter: { toString: 0 } },
          })),
        }),
        add(
          drawing("oddName", { a: [30, 20] }, [
            constrain(
              "size",
              "LENGTH",
              { ...text("localFirst", "a"), value: { toString: 0 } },
              quantity("length", "30 mm"),
            ),
          ]),
        ),
      ],
    });
    expect(saved).toMatchObject({ revision: 2, problems: [] });
  }),
);

it("works out plain lengths, and nothing it is not sure about", () => {
  const variables = new Map([["width", 0.05]]);
  for (const [text, meters] of [
    ["25 mm", 0.025],
    ["-(#width - 1 cm) / 2", -0.02],
    ["2 in / 2 + 0.4 in", 0.03556],
    ["9.5*mm", 0.0095],
    ["(3/4) in", 0.01905],
    ["sqrt(4) mm", 0.002],
    ["sqrt(#width ^ 2 - (3 cm) ^ 2)", 0.04],
    ["#width ^ 2 / (25 mm)", 0.1],
    ["2 * #width / PI", 0.1 / Math.PI],
  ] as const)
    expect(lengthOf(text, variables), text).toBeCloseTo(meters, 9);
  for (const text of [
    "",
    "20",
    "#gone",
    "1 1/2 in",
    "3 ft 2 in",
    "1/2 in",
    "30 deg",
    "2 mm * 3 mm",
    "sqrt(4 mm)",
    "sqrt(-(4 mm) ^ 2)",
    "sqrt((4 mm) ^ 2 + 2 mm)",
    "#width ^ 2",
    "#width ^ (2 mm)",
    "sqrt(4) mm extra",
    "5 mm)",
  ])
    expect(lengthOf(text, variables), text).toBeNull();
});

it("reads number fields the way Onshape does", () => {
  for (const good of [
    "25 mm",
    "-1.5707963267948966*rad",
    "5.0E-4*m",
    "(32/2) mm",
    "3 ft 2 in",
    "1 1/2 in",
    "#a > 2 mm ? #b : max(1 mm, #c.x[0])",
  ])
    expect(parseExpression(good).problem, good).toBeNull();
  for (const bad of [
    "",
    "1.2.3 mm",
    "2 + 2 2 mm",
    "1 ? 2",
    "1 : 2",
    "(1 mm",
    "1 mm)",
    "2 * ",
    "wide",
  ])
    expect(parseExpression(bad).problem, bad).not.toBeNull();
});

// Recorded Onshape feature lists that may not be redistributed. Set CAD_FIXTURES_DIR to run these.
const recordedDir = process.env.CAD_FIXTURES_DIR;
const recordedLists = recordedDir
  ? NodeFS.readdirSync(recordedDir).filter((name) =>
      /^(onshape-sample-.*|new-holes)-features\.json$/.test(name),
    )
  : [];
const readRecorded = (
  name: string,
): {
  readonly features: ReadonlyArray<{ readonly featureId: string }>;
  readonly featureStates: Readonly<Record<string, { readonly featureStatus: string }>>;
} => JSON.parse(NodeFS.readFileSync(`${recordedDir}/${name}`, "utf8"));
for (const name of recordedLists)
  live(`changes nothing when the features of ${name} are sent back as they were read`, () =>
    Effect.gen(function* () {
      const recorded = readRecorded(name);
      const agent = yield* connect(recorded.features);
      for (const { featureId } of recorded.features)
        for (let cursor: number | null = 0; cursor !== null;) {
          const page: Result = yield* agent.call("cad_read", { featureId, cursor });
          yield* agent.call("cad_edit", {
            revision: page.revision,
            edits: [{ action: "update", featureId, changes: page.feature }],
          });
          cursor = page.nextCursor ?? null;
        }
      expect(agent.drafts.get(mine)?.operations).toEqual([]);
    }),
  );
for (const name of recordedLists)
  live(`finds nothing wrong with what Onshape built in ${name}`, () =>
    Effect.gen(function* () {
      const recorded = readRecorded(name);
      const agent = yield* connect([]);
      yield* agent.copies.drawAsUser(mine, recorded.features);
      const { problems } = yield* agent.call("cad_check");
      expect(
        problems.filter(
          ({ featureId }) => recorded.featureStates[featureId]?.featureStatus !== "ERROR",
        ),
      ).toEqual([]);
    }),
  );

// A preview is not a Send. A later edit, undo or refresh must not rewrite what the user
// clicked. A lost reply is not a success or a reason to send again.
live("answers from the clicked sizes through newer edits, undo and the refresh after merge", () =>
  Effect.gen(function* () {
    const agent = yield* connect(bracket.features, [sizes]);
    const set = (expression: string) =>
      agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [setSpan(expression)],
      });
    yield* set("90 mm");
    expect((yield* agent.call("cad_read")).sent).toBeUndefined();
    const clicked = agent.drafts.get(mine)!;
    const send = (state: CadBatchState) =>
      agent.send({
        batchId: CadBatchId.make("span"),
        plan: {
          source: clicked.manifest!.source,
          draftRevision: clicked.revision,
          operations: [],
          variableChanges: clicked.variableChanges,
        },
        state,
        agreed: {},
        branchWorkspaceId: null,
        checkedAgainst: null,
        checkedBranch: null,
        replacedBranchIds: [],
        featureIds: {},
        createdAt: "2026-12-25T00:00:00.000Z",
      });
    send({ _tag: "applying", appliedOperations: 0 });
    const read = Effect.map(agent.call("cad_read"), (result) => result.sent?.join(" "));
    expect(yield* read).toMatch(/running.*#span.*80 mm -> 90 mm/);
    // An unrelated save advances the document version but keeps the draft and its history.
    yield* agent.copies.syncTables(mine, [sizes]);
    expect(yield* read).not.toMatch(/not included/i);
    expect(agent.drafts.get(mine)!.manifest!.source.microversionId).not.toBe(
      clicked.manifest!.source.microversionId,
    );
    yield* set("100 mm");
    send({ _tag: "merging" });
    for (const tool of ["cad_check", "cad_read"]) {
      const { sent } = yield* agent.call(tool);
      expect(sent?.join(" ")).toMatch(/running.*80 mm -> 90 mm.*not included.*90 mm -> 100 mm/i);
    }
    yield* set("80 mm");
    expect(yield* read).toMatch(/not included.*90 mm -> 80 mm/i);
    send({ _tag: "interrupted", during: "merging" });
    expect(yield* read).toMatch(/unknown.*do not.*again/i);
    send({ _tag: "failed", failure: { _tag: "stopped", reason: "branch-missing" } });
    expect(yield* read).toMatch(/failed/i);
    send({ _tag: "discarded", mayBeInMain: false });
    expect(yield* read).toMatch(/stopped/i);
    yield* set("90 mm");
    const merged = { mergedInto: null, microversionId: clicked.manifest!.source.microversionId };
    send({ _tag: "merged-unverified", ...merged, unchecked: true });
    expect(yield* read).toMatch(/unverified/i);
    send({ _tag: "merged", ...merged, unchecked: false });
    yield* agent.copies.syncTables(
      mine,
      [{ ...sizes, variables: [size("span", "90 mm"), ...sizes.variables.slice(1)] }],
      agent.drafts.get(mine)!.revision,
    );
    expect(yield* read).toMatch(/in Onshape.*80 mm -> 90 mm/);
    expect(yield* read).not.toMatch(/not included/i);
  }),
);

live("tells what became of the last send, and where Onshape built something else", () =>
  Effect.gen(function* () {
    // As Onshape keeps a name that reads "Plate #1".
    const agent = yield* connect(
      plate.map((one) => (one.featureId === plateIds.plate ? { ...one, name: "Plate ##1" } : one)),
    );
    const { manifest, revision } = yield* agent.copies.mirror.readDraft({ threadId: mine });
    const sentLines = Effect.map(agent.call("cad_check"), ({ sent }) => sent);
    expect(yield* sentLines).toBeUndefined();
    const send = (
      state: CadBatchState,
      elementId = manifest!.source.elementId,
      unsure: Pick<CadBatch, "mayBeInMain"> = {},
    ) =>
      agent.send({
        ...unsure,
        batchId: CadBatchId.make("sent"),
        plan: {
          source: { ...manifest!.source, elementId },
          draftRevision: revision,
          operations: [],
        },
        state,
        branchWorkspaceId: null,
        checkedAgainst: null,
        checkedBranch: null,
        replacedBranchIds: [],
        // Onshape gave the plate another id than the draft has.
        featureIds: {
          [OnshapeFeatureId.make(plateIds.plate)]: OnshapeFeatureId.make("FromOnshape"),
        },
        createdAt: "2026-12-25T00:00:00.000Z",
      });
    const ready = (shape?: CadShapeCheck) =>
      ({ _tag: "ready-to-merge", problems: [], ...(shape && { shape }) }) as const;

    send({ _tag: "checking" });
    expect((yield* sentLines)?.[0]).toMatch(/checking/i);
    // A send of an older version, which compared nothing.
    send(ready());
    expect(yield* sentLines).toHaveLength(1);
    send(ready({ _tag: "same" }));
    expect((yield* sentLines)![1]).toContain("is the one that this computer built");
    send(ready({ _tag: "not-compared", reason: "out-of-time" }));
    expect((yield* sentLines)![1]).toBe(
      "Weaver could not compare Onshape's shape with one from this computer.",
    );

    const place = {
      min: [0.1055, 0.03, 0],
      max: [0.1345, 0.0586, 0.006],
      off: 0.01432,
      material: "less",
      faceIds: ["JHD"],
      featureIds: [OnshapeFeatureId.make("FromOnshape")],
    } as const;
    const differs = {
      _tag: "differs",
      places: Array.from({ length: 20 }, () => place),
      placeCount: 31,
      parts: { here: 1, onshape: 2 },
    } as const;
    send(ready(differs));
    const lines = (yield* sentLines)!;
    expect(lines[1]).toContain("in 31 places");
    expect(lines[2]).toBe("Onshape has 2 parts, and this computer 1.");
    expect(lines[3]).toBe(
      `Onshape has less material around (120, 44.3, 3) mm, in a box of 29 x 28.6 x 6 mm, up to 14.3 mm off. Made by "Plate #1" (${plateIds.plate}).`,
    );
    expect(lines).toContain("19 more places are not shown.");

    // After a merge whose answer got lost, main may have all of it.
    send(ready(differs), undefined, { mayBeInMain: true });
    const unsure = (yield* sentLines)!;
    expect(unsure[0]).toContain("nobody knows whether main has it");
    expect(unsure.join(" ")).not.toMatch(/not merged|discard/);

    // Of another part, whose branch is still open.
    send(ready(differs), OnshapeElementId.make("f".repeat(24)));
    expect(yield* sentLines).toBeUndefined();
  }),
);

for (const action of ["add", "change query", "change type"]) {
  live("handwritten deletion with a tied farthest pick stays unchecked on " + action, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("import");
      const featureId = "customPick";
      const farthest = (direction: string) =>
        query(
          "entities",
          'query=qFarthestAlong(qCreatedBy(makeId("lugs"), EntityType.BODY),vector(' +
            direction +
            "));",
        );
      const deletion = {
        featureId,
        featureType: "deleteBodies",
        name: "Clear end",
        parameters: [farthest("0,0,1")],
      };
      if (action === "change query") {
        const good = yield* agent.call("cad_edit", {
          revision: 1,
          edits: [{ action: "add", feature: { ...deletion, parameters: [farthest("1,0,0")] } }],
        });
        yield* agent.build;
        expect(good.warning).toMatch(/couldn.t be checked/i);
        expect(agent.drawnParts().map((p) => p.partId)).toEqual(["a", "c"]);
      }
      if (action === "change type") {
        yield* agent.call("cad_edit", {
          revision: 1,
          edits: [
            {
              action: "add",
              feature: { featureId, featureType: "importDerived", name: "Guide", parameters: [] },
            },
          ],
        });
      }
      const revision = agent.drafts.get(mine)!.revision;
      const saved = yield* agent.call("cad_edit", {
        revision,
        edits: [
          action === "add"
            ? { action: "add", feature: deletion }
            : { action: "update", featureId, changes: deletion },
        ],
      });
      expect(saved.revision).toBe(revision + 1);
      yield* agent.build;
      let picture: CadLocalResult | undefined;
      agent.picture((r) => (picture = r));
      const check = yield* agent.call("cad_check");
      expect.soft(saved.warning).toMatch(/Clear end.*couldn.t be checked/i);
      expect.soft(check.rebuilt.join(" ")).toMatch(/Clear end.*couldn.t be checked/i);
      expect(picture?.coverage?.features).toMatchObject([
        { featureId, drawn: false, unchecked: true },
      ]);
    }),
  );
}
const rawRemoval = (pick: string) => ({
  featureId: "removeEnd",
  featureType: "deleteBodies",
  name: "Remove end",
  parameters: [query("entities", "query=" + pick + ";")],
});
const everyBody = "qAllSolidBodies()";
const highPick = rawRemoval("qFarthestAlong(" + everyBody + ",vector(0,0,1))");
live(
  "handwritten deletion warns if a new size changes the farthest body in a complete rebuild",
  () =>
    Effect.gen(function* () {
      const right = blocks("right", "Right", [0.1]).map((f) => ({
        ...f,
        parameters: f.parameters.map((p) =>
          "parameterId" in p && p.parameterId === "depth" ? { ...p, expression: "40 mm" } : p,
        ),
      }));
      const features = [...blocks("left", "Left", [0]), ...right, ...sizedPost()];
      const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
      const path = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
      const agent = yield* connect(
        features,
        [sizes],
        undefined,
        yield* (yield* FileSystem.FileSystem).readFile(path!),
      );
      const saved = yield* agent.call("cad_edit", {
        revision: 1,
        edits: [{ action: "add", feature: highPick }],
      });
      yield* agent.build;
      expect(agent.drawnParts().map((p) => p.name)).toEqual(["Left", "Right"]);
      expect.soft(saved.warning ?? "").toMatch(/later size change/i);
      expect(saved.warning).toMatch(/couldn.t be checked/i);
      const next = yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("20 mm")] });
      yield* agent.build;
      let pic: CadLocalResult | undefined;
      agent.picture((r) => (pic = r));
      yield* agent.call("cad_check");
      expect(pic?.stop).toBeNull();
      expect(agent.drawnParts().map((p) => p.name)).toEqual(["Left", "Post"]);
      expect.soft([next.warning, ...next.rebuilt].join(" ")).toMatch(/couldn.t be checked/i);
      expect
        .soft(pic?.coverage?.features)
        .toMatchObject([{ featureId: "removeEnd", drawn: true, unchecked: true }]);
      yield* agent.call("cad_edit", { revision: 3, edits: [setSpan("80 mm")] });
      yield* agent.build;
      yield* agent.call("cad_check");
      expect(pic?.coverage?.features).toMatchObject([
        { featureId: "removeEnd", drawn: true, unchecked: true },
      ]);
    }),
);
live("handwritten deletion of every solid succeeds with an empty drawing", () =>
  Effect.gen(function* () {
    const agent = yield* connect(blocks("left", "Left", [0]));
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature: rawRemoval(everyBody) }],
    });
    expect(saved.warning).toMatch(/couldn.t be checked/i);
    expect(saved.rebuilt.join(" ")).not.toMatch(/isn.t drawn/i);
    expect(saved.rebuilt.join(" ")).toMatch(/makes no solid/i);
  }),
);
live("handwritten deletion on a slow rebuild is still pending", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("import");
    agent.holdStart(Effect.sleep("10 seconds"));
    const [saved] = yield* timed(
      agent.call("cad_edit", { revision: 1, edits: [{ action: "add", feature: highPick }] }),
    );
    yield* TestClock.adjust("10 seconds");
    expect(saved.warning).toMatch(/not checked yet/i);
    expect(saved.warning).not.toMatch(/couldn.t be checked/i);
  }),
);
live("handwritten deletion renamed from sync has no new warning", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("import", [highPick]);
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "update", featureId: "removeEnd", changes: { name: "New label" } }],
    });
    yield* agent.build;
    let pic: CadLocalResult | undefined;
    agent.picture((r) => (pic = r));
    yield* agent.call("cad_check");
    expect.soft(saved.warning ?? "").not.toMatch(/couldn.t be checked|later size change/i);
    expect(pic?.coverage?.features[0]?.unchecked).toBeUndefined();
  }),
);
live("handwritten deletion with an empty pick explains that it matched no parts", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("import");
    const answer = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature: rawRemoval("qNothing()") }],
    });
    expect(answer.revision).toBe(2);
    yield* agent.build;
    const check = yield* agent.call("cad_check");
    expect(check.rebuilt.join(" ")).toMatch(/no parts|no bodies|matches nothing/i);
  }),
);

live("handwritten deletion on an unsynced part still uses the complete rebuild", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    yield* agent.copies.mirror.startPart({ threadId: mine }, "user");
    const empty = yield* agent.call("cad_read");
    const saved = yield* agent.call("cad_edit", {
      revision: empty.revision,
      edits: [
        ...blocks("left", "Left", [0]).map((feature) => ({ action: "add", feature })),
        { action: "add", feature: rawRemoval(everyBody) },
      ],
    });
    expect(saved.revision).toBe(empty.revision + 1);
    expect(saved.warning).toMatch(/couldn.t be checked/i);
  }),
);

live("an edited custom feature warns that removing parts cannot be checked", () =>
  Effect.gen(function* () {
    const agent = yield* connect(plate);
    const feature = {
      featureId: "trim",
      name: "Trim",
      featureType: "trimPlate",
      namespace: "parts::plates",
      parameters: [quantity("depth", "1 mm")],
    };
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature }],
    });
    expect(saved.warning).toMatch(/check whether .*removes parts/i);
    const renamed = yield* agent.call("cad_edit", {
      revision: saved.revision,
      edits: [{ action: "update", featureId: "trim", changes: { name: "Trim plate" } }],
    });
    expect(renamed.warning ?? "").not.toMatch(/removes parts/i);
    const resized = yield* agent.call("cad_edit", {
      revision: renamed.revision,
      edits: [update("trim", quantity("depth", "2 mm"))],
    });
    expect(resized.warning ?? "").not.toMatch(/removes parts/i);
  }),
);

live("handwritten deletion within a radius can change the selected solids after a resize", () =>
  Effect.gen(function* () {
    const features = [
      ...blocks("left", "Left", [0]),
      ...sizedPost(),
      ...blocks("far", "Far", [0.6]),
    ];
    const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
    const path = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
    const agent = yield* connect(
      features,
      [sizes],
      undefined,
      yield* (yield* FileSystem.FileSystem).readFile(path!),
    );
    const feature = rawRemoval(
      "qWithinRadius(qAllSolidBodies(), vector(150,0,80) * millimeter, 160 * millimeter)",
    );
    const saved = yield* agent.call("cad_edit", {
      revision: 1,
      edits: [{ action: "add", feature }],
    });
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Far"]);
    expect.soft(saved.warning ?? "").toMatch(/later size change/i);
    const next = yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("20 mm")] });
    yield* agent.build;
    expect(agent.drawnParts().map((p) => p.name)).toEqual(["Post", "Far"]);
    expect([next.warning, ...next.rebuilt].join(" ")).toMatch(/couldn.t be checked/i);
  }),
);

live("two verified deletions in a complete drawing survive a rename and a size round trip", () =>
  Effect.gen(function* () {
    const features = [
      ...blocks("left", "Left", [0]),
      ...blocks("right", "Right", [0.1]),
      ...sizedPost(),
    ];
    const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
    const path = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
    const agent = yield* connect(
      features,
      [sizes],
      undefined,
      yield* (yield* FileSystem.FileSystem).readFile(path!),
    );
    const edit = Effect.fnUntraced(function* (change: object) {
      yield* agent.call("cad_edit", {
        revision: agent.drafts.get(mine)!.revision,
        edits: [change],
      });
      yield* agent.build;
    });
    yield* edit({ action: "deletePart", part: "Left" });
    yield* edit({ action: "deletePart", part: "Right" });
    let result: CadLocalResult | undefined;
    agent.picture((r) => (result = r));
    const check = Effect.gen(function* () {
      yield* agent.call("cad_check");
      expect(result?.stop).toBeNull();
      expect(result?.coverage?.features.filter((f) => f.unchecked)).toEqual([]);
      expect(agent.drawnParts().map((p) => p.name)).toEqual(["Post"]);
    });
    yield* edit({ action: "update", featureId: "left", changes: { name: "First" } });
    yield* check;
    yield* edit(setSpan("120 mm"));
    yield* check;
    yield* edit(setSpan("80 mm"));
    yield* check;
  }),
);

for (const step of ["sync", "tab switch", "working file", "Undo"] as const)
  live("direct deletion keeps an earlier verified pick after " + step, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("import");
      const { copies } = agent;
      const read = copies.mirror.readDraft({ threadId: mine });
      yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
      yield* agent.build;
      const before = yield* read;
      if (step === "sync") yield* copies.syncFeatures(mine, before.baseFeatures, "keep");
      if (step === "tab switch") {
        yield* copies.importInto(mine, 0, before.revision);
        yield* copies.importInto(mine, 1, (yield* read).revision);
      }
      if (step === "working file") {
        yield* copies.overwriteWorkingFile(
          mine,
          JSON.stringify({
            revision: before.revision,
            features: before.workingFeatures.map((f) =>
              f.featureType === "deleteBodies" ? { ...f, name: "Remove first" } : f,
            ),
          }),
        );
      }
      if (step === "Undo") {
        yield* agent.call("cad_edit", {
          revision: before.revision,
          edits: [{ action: "delete", featureId: "deletePart1" }],
        });
        yield* copies.editAsUser(
          mine,
          diffFeatures((yield* read).workingFeatures, before.workingFeatures),
        );
      }
      const current = yield* read;
      yield* agent.build;
      const next = yield* agent.call("cad_edit", { revision: current.revision, steps: "delete b" });
      expect(next.revision).toBe(current.revision + 1);
    }),
  );

live("handwritten deletion cannot impersonate or rewrite a generated pick", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("import");
    yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
    const before = agent.drafts.get(mine)!;
    const feature = before.workingFeatures.at(-1)!;
    for (const edit of [
      { action: "add", feature: { ...feature, featureId: "deletePart2" } },
      {
        action: "update",
        featureId: feature.featureId,
        changes: { parameters: highPick.parameters },
      },
    ]) {
      expect(yield* agent.refusal("cad_edit", { revision: 2, edits: [edit] })).toMatch(
        /deletePart again/i,
      );
      expect(agent.drafts.get(mine)).toEqual(before);
    }
  }),
);

for (const step of ["sync", "tab", "Undo and Redo", "rename", "toggle"] as const)
  live("handwritten deletion remains unchecked after " + step, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("import");
      const { copies } = agent;
      const read = copies.mirror.readDraft({ threadId: mine });
      const feature = rawRemoval(
        'qFarthestAlong(qCreatedBy(makeId("lugs"), EntityType.BODY),vector(1,0,0))',
      );
      yield* agent.call("cad_edit", { revision: 1, edits: [{ action: "add", feature }] });
      yield* agent.build;
      const before = yield* read;
      if (step === "sync") yield* copies.syncFeatures(mine, before.baseFeatures, "keep");
      if (step === "tab") {
        yield* copies.importInto(mine, 0, before.revision);
        yield* copies.importInto(mine, 1, (yield* read).revision);
      }
      if (step === "Undo and Redo") {
        yield* copies.editAsUser(mine, diffFeatures(before.workingFeatures, before.baseFeatures));
        yield* copies.editAsUser(mine, diffFeatures(before.baseFeatures, before.workingFeatures));
      }
      if (step === "rename" || step === "toggle") {
        for (const changes of step === "rename"
          ? [{ name: "Other" }]
          : [{ suppressed: true }, { suppressed: false }])
          yield* agent.call("cad_edit", {
            revision: (yield* read).revision,
            edits: [{ action: "update", featureId: feature.featureId, changes }],
          });
      }
      // A restored panel picture is deliberately withheld from cad_check.
      const pic = yield* agent.build;
      const checked = yield* agent.call("cad_check");
      expect(checked.rebuilt.join(" ")).toMatch(/couldn.t be checked/i);
      expect(pic?.coverage?.features[0]?.unchecked).toBe(true);
    }),
  );

const madeByLugs = 'qCreatedBy(makeId("lugs"), EntityType.BODY)';
for (const [label, expression, unchecked] of [
  ["creator", madeByLugs, false],
  ["filtered union", "qUnion([qBodyType(" + madeByLugs + ", BodyType.SOLID)])", false],
  ["nested position", "qUnion([qFarthestAlong(" + madeByLugs + ",vector(1,0,0))])", true],
] as const)
  live("handwritten deletion distinguishes " + label, () =>
    Effect.gen(function* () {
      const agent = yield* resizedLugs("import");
      const saved = yield* agent.call("cad_edit", {
        revision: 1,
        edits: [{ action: "add", feature: rawRemoval(expression) }],
      });
      yield* agent.build;
      let pic: CadLocalResult | undefined;
      agent.picture((r) => (pic = r));
      yield* agent.call("cad_check");
      expect(!!pic?.coverage?.features[0]?.unchecked).toBe(unchecked);
      expect(/couldn.t be checked/i.test(saved.warning ?? "")).toBe(unchecked);
    }),
  );

live("handwritten deletion in a file loses the generated exemption when its query changes", () =>
  Effect.gen(function* () {
    const agent = yield* resizedLugs("import");
    yield* agent.call("cad_edit", { revision: 1, steps: "delete a" });
    const before = agent.drafts.get(mine)!;
    yield* agent.copies.overwriteWorkingFile(
      mine,
      JSON.stringify({
        revision: before.revision,
        features: before.workingFeatures.map((f) =>
          f.featureId === "deletePart1" ? { ...f, parameters: highPick.parameters } : f,
        ),
      }),
    );
    yield* agent.call("cad_read");
    const picture = yield* agent.build;
    expect(picture.coverage?.features[0]?.unchecked).toBe(true);
    expect((yield* agent.call("cad_check")).rebuilt.join(" ")).toMatch(/couldn.t be checked/i);
  }),
);

const withAnswers = Effect.fnUntraced(function* () {
  let message = "first";
  const agent = yield* connect(plate, [sizes]).pipe(
    Effect.provideService(CadRequests.CadRequests, {
      current: () => Effect.sync(() => MessageId.make(message)),
      at: () => Effect.succeed(null),
      textOf: () => Effect.succeed(null),
    }),
  );
  return { ...agent, answer: (id: string) => void (message = id) };
});
live("cad_edit restores an entire answer including construction lines, constraints and sizes", () =>
  Effect.gen(function* () {
    const agent = yield* withAnswers();
    yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("95 mm")] });
    const before = agent.drafts.get(mine)!;
    agent.answer("bridge");
    const changes = {
      entities: plateSketch.entities.map((e, i) => ({
        ...e,
        entityId: "bridge" + i,
        isConstruction: true,
      })),
      constraints: plateSketch.constraints.map((c, i) => ({ ...c, entityId: "mark" + i })),
    };
    const saved = yield* agent.call("cad_edit", {
      revision: before.revision,
      edits: [setSpan("120 mm"), { action: "update", featureId: plateIds.outline, changes }],
    });
    expect(saved.restore).toBe(before.revision);
    const next = yield* agent.call("cad_edit", {
      revision: saved.revision,
      edits: [update(plateIds.plate, quantity("depth", "8 mm"))],
    });
    expect(next.restore).toBe(before.revision);
    const changed = agent.drafts.get(mine)!;
    expect(featureIn(agent.drafts, plateIds.outline).entities).toHaveLength(
      plateSketch.entities.length + 4,
    );
    agent.answer("undo");
    yield* agent.handOver;
    const restored = yield* agent.call("cad_edit", {
      revision: next.revision,
      restore: next.restore,
    });
    expect(restored.revision).toBe(changed.revision + 1);
    expect(restored.changes.join(" ")).toMatch(/assembly placements.*stay/i);
    const compare = (expected: CadDraft) =>
      expect(agent.drafts.get(mine)).toEqual({
        ...expected,
        revision: agent.drafts.get(mine)!.revision,
      });
    compare(before);
    const go = Effect.fnUntraced(function* (step: "undoTo" | "redoTo") {
      const [current] = yield* agent.history;
      const version = yield* agent.copies.mirror.readDraftVersion({
        threadId: mine,
        revision: current![step]!,
      });
      yield* agent.copies.mirror.updateDraft(
        {
          threadId: mine,
          revision: current!.revision,
          operations: diffFeatures(
            agent.drafts.get(mine)!.workingFeatures,
            version.workingFeatures,
          ),
          variableChanges: version.variableChanges,
          partLooks: version.partLooks ?? [],
        },
        "user",
      );
      yield* agent.call("cad_read");
    });
    yield* go("undoTo");
    compare(changed);
    yield* go("redoTo");
    compare(before);
  }),
);

for (const later of ["user", "agent", "sync"])
  live("cad_edit refuses to restore across a newer " + later + " edit", () =>
    Effect.gen(function* () {
      const agent = yield* withAnswers();
      yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("100 mm")] });
      agent.answer("newer");
      if (later === "agent")
        yield* agent.call("cad_edit", { revision: 2, edits: [setSpan("110 mm")] });
      else if (later === "sync") yield* agent.copies.syncFeatures(mine, plate.slice(0, 2));
      else
        yield* agent.editAsUser([
          { _tag: "delete-feature", featureId: OnshapeFeatureId.make(plateIds.plate) },
        ]);
      agent.answer("undo");
      yield* agent.call("cad_read");
      const before = agent.drafts.get(mine)!;
      expect(yield* agent.refusal("cad_edit", { revision: 2, restore: 1 })).toMatch(
        /draft changed/i,
      );
      expect(yield* agent.refusal("cad_edit", { revision: before.revision, restore: 1 })).toMatch(
        later === "sync" ? /sync/i : /newer/i,
      );
      expect(agent.drafts.get(mine)).toEqual(before);
    }),
  );

for (const handwritten of [true, false])
  live(
    "restoring a removed deletion preserves " +
      (handwritten ? "an identity warning" : "a generated pick"),
    () =>
      Effect.gen(function* () {
        let message = "first";
        const right = blocks("right", "Right", [0.1]).map((f) => ({
          ...f,
          parameters: f.parameters.map((p) =>
            "parameterId" in p && p.parameterId === "depth" ? { ...p, expression: "40 mm" } : p,
          ),
        }));
        const features = [...blocks("left", "Left", [0]), ...right, ...sizedPost()];
        const seed = yield* importParts(new Map([[mine, features]]), [sizes]);
        const path = yield* (yield* makeOnshapeShape(seed.mirror))(mine);
        const agent = yield* connect(
          features,
          [sizes],
          undefined,
          yield* (yield* FileSystem.FileSystem).readFile(path!),
        ).pipe(
          Effect.provideService(CadRequests.CadRequests, {
            current: () => Effect.sync(() => MessageId.make(message)),
            at: () => Effect.succeed(null),
            textOf: () => Effect.succeed(null),
          }),
        );
        const current = () => agent.drafts.get(mine)!;
        yield* agent.call("cad_edit", {
          revision: 1,
          edits: [
            handwritten
              ? { action: "add", feature: highPick }
              : { action: "deletePart", part: "Left" },
          ],
        });
        const feature = current().workingFeatures.at(-1)!;
        const remove = { action: "delete", featureId: feature.featureId };
        if (handwritten)
          yield* agent.call("cad_edit", {
            revision: current().revision,
            edits: [setSpan("20 mm")],
          });
        yield* agent.build;
        const before = current();
        message = "remove";
        const answer = yield* agent.call("cad_edit", {
          revision: before.revision,
          edits: [remove],
        });
        expect(answer.restore).toBe(before.revision);
        message = "undo";
        yield* agent.call("cad_edit", { revision: answer.revision, restore: answer.restore });
        yield* agent.build;
        expect(current()).toEqual({ ...before, revision: current().revision });
        let result: CadLocalResult | undefined;
        agent.picture((r) => (result = r));
        yield* agent.call("cad_check");
        expect(result?.coverage?.features).toHaveLength(1);
        expect(!!result?.coverage?.features[0]?.unchecked).toBe(handwritten);
      }),
  );

live("cad_edit restore after a move works from cad_read and refuses extra fields", () =>
  Effect.gen(function* () {
    const agent = yield* withAnswers();
    const a = unbuilt("first");
    const b = unbuilt("second");
    yield* agent.call("cad_edit", { revision: 1, edits: adding(a, b) });
    const before = agent.drafts.get(mine)!;
    agent.answer("move");
    const moved = yield* agent.call("cad_edit", {
      revision: before.revision,
      edits: [
        { action: "delete", featureId: "first" },
        { action: "add", feature: a, afterFeatureId: "second" },
      ],
    });
    expect(agent.drafts.get(mine)!.workingFeatures.at(-1)?.featureId).toBe("first");
    agent.answer("undo");
    yield* agent.handOver;
    const read = yield* agent.call("cad_read");
    expect.soft(read.restore).toBe(before.revision);
    const undo = { revision: moved.revision, restore: before.revision };
    for (const extra of [{ steps: "delete" }, { edits: adding(a) }, { part: "Plate" }])
      expect(yield* agent.refusal("cad_edit", { ...undo, ...extra })).toMatch(/restore alone/i);
    const restored = yield* agent.call("cad_edit", undo);
    expect(agent.drafts.get(mine)!.workingFeatures).toEqual(before.workingFeatures);
    expect(yield* agent.refusal("cad_edit", { ...undo, revision: restored.revision })).toMatch(
      /ask the user|undo in the panel/i,
    );
    expect((yield* agent.call("cad_read")).restore).toBeUndefined();
  }),
);
live("cad_edit restore refuses a user edit during the answer", () =>
  Effect.gen(function* () {
    const agent = yield* withAnswers();
    yield* agent.call("cad_edit", { revision: 1, edits: [setSpan("100 mm")] });
    yield* agent.editAsUser([
      { _tag: "delete-feature", featureId: OnshapeFeatureId.make(plateIds.plate) },
    ]);
    const latest = yield* agent.call("cad_edit", { revision: 3, edits: [setSpan("120 mm")] });
    expect(latest.restore).toBeUndefined();
    agent.answer("undo");
    expect(yield* agent.refusal("cad_edit", { revision: 4, restore: 1 })).toMatch(/newer/i);
  }),
);
