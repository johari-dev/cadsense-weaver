import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { assert, it } from "@effect/vitest";
import {
  AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthSessionId,
  CALM_HOST_PRESSURE,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  WS_METHODS,
  WsRpcGroup,
  WsSubscribeServerConfigRpc,
  OrchestrationV2ThreadStreamItem,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfigStreamEvent,
  ServerSettingsUpdateResult,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationProjectShell,
  type ProviderOptionDescriptor,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as Context from "effect/Context";
import * as Ws from "./ws.ts";
import { makeShellChangeLog } from "./orchestration-v2/ShellChangeLog.ts";
import { type Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as Keybindings from "./keybindings.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import {
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
} from "./ws.ts";

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateCommand: null,
      canUpdate: false,
      checkedAt: null,
      message: null,
    },
    workspaceSnapshots: [
      { cwd: "/repo", checkedAt: "2026-10-25T00:00:00.000Z", slashCommands: [], skills: [] },
    ],
  };

  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: "2026-10-25T00:05:00.000Z",
          versionAdvisory: {
            ...base.versionAdvisory!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ],
    ),
  );
  assert.isFalse(sameProvidersIgnoringCheckedAt([base], [{ ...base, status: "warning" }]));
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [{ ...base, versionAdvisory: { ...base.versionAdvisory!, latestVersion: "1.1.0" } }],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          workspaceSnapshots: [
            { cwd: "/repo", checkedAt: "2026-10-25T00:05:00.000Z", slashCommands: [], skills: [] },
          ],
        },
      ],
    ),
  );
});
const TEST_DEFAULT_ISO = "2026-10-27T00:00:00.000Z";
const TEST_DEFAULT_DATE = DateTime.makeUnsafe(TEST_DEFAULT_ISO);

const makeTestProjectShell = (
  overrides: Partial<OrchestrationProjectShell> & { readonly id: ProjectId },
): OrchestrationProjectShell => ({
  title: overrides.id,
  workspaceRoot: `/tmp/${overrides.id}`,
  defaultModelSelection: null,
  createdAt: TEST_DEFAULT_ISO,
  updatedAt: TEST_DEFAULT_ISO,
  ...overrides,
});

const makeEmptyThreadProjection = (
  thread: OrchestrationV2AppThread,
): OrchestrationV2ThreadProjection => ({
  thread,
  runs: [],
  attempts: [],
  nodes: [],
  messages: [],
  turnItems: [],
  visibleTurnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  plans: [],
  subagents: [],
  runtimeRequests: [],
  contextHandoffs: [],
  contextTransfers: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  updatedAt: thread.updatedAt,
});

const makeTestAppThread = (
  overrides: Partial<OrchestrationV2AppThread> & { readonly id: ThreadId },
): OrchestrationV2AppThread => {
  const instanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("project:test"),
    title: overrides.id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    forkedFrom: null,
    createdAt: TEST_DEFAULT_DATE,
    updatedAt: TEST_DEFAULT_DATE,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    ...overrides,
  };
};

const pickWsRpcs = <
  const Tags extends ReadonlyArray<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES>,
>(
  tags: Tags,
) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  );

const overrideService = <Id, S extends object>(
  tag: Context.Service<Id, S>,
  overrides: Partial<S>,
) =>
  Layer.effect(
    tag,
    Effect.map(tag, (base) => tag.of({ ...base, ...overrides })),
  );

const provideServiceOverride =
  <Id, S extends object>(tag: Context.Service<Id, S>, overrides: Partial<S>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(tag, (base) =>
      Effect.provideService(effect, tag, tag.of({ ...base, ...overrides })),
    );

const makeServerConfigRpcLayer = (id: string, scopes: ReadonlyArray<AuthEnvironmentScope> = []) =>
  Ws.layerServerConfigWsRpc({
    currentSession: {
      sessionId: AuthSessionId.make(id),
      subject: id,
      method: "browser-session-cookie",
      scopes: [...scopes],
    },
    settingsClient: { secretReferences: true },
  });

const makeLayerConfigSources = () => {
  const base = ServerEnvironment.layerIdentity.pipe(
    Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-config-" })),
  );
  const platform = Layer.mergeAll(
    FeatureFlags.layer,
    McpProviderSessions.layer,
    EventLoopMonitor.layer,
    Keybindings.layer,
    ProviderInstanceRegistry.layerEmpty,
    ExternalLauncher.layer,
    SessionStore.layer,
    PairingGrantStore.layer,
    Layer.succeed(
      HostResources.HostResources,
      HostResources.HostResources.of({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 1,
          availableMemoryBytes: 0,
          totalMemoryBytes: 0,
          diskFreeBytes: null,
          diskTotalBytes: null,
        }),
        pressure: Stream.never,
        readPressure: Effect.succeed(CALM_HOST_PRESSURE),
      }),
    ),
  ).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(
    SecretResolver.layer,
    EnvironmentAuth.layer,
    overrideService(ExternalLauncher.ExternalLauncher, {
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveSettledAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
      resolveSettledFileManagerRevealKind: () => Effect.undefined,
    }),
    overrideService(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeed("/t3/scratch"),
      namedProjectsRoot: process.cwd(),
    }),
  ).pipe(Layer.provideMerge(platform));
};

const layerConfigSources = makeLayerConfigSources();

const layerServerConfigRpcServices = (id: string) =>
  Layer.mergeAll(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make(id),
          label: id,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.0.0",
          capabilities: {},
        }),
      }),
    ),
    overrideService(EnvironmentAuth.EnvironmentAuth, {
      getDescriptor: () =>
        Effect.succeed({
          policy: "loopback-browser",
          bootstrapMethods: [],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: `${id}-session`,
        }),
    }),
  );

const ReplayTestLayer = Layer.mergeAll(
  OrchestrationEventStore.layer,
  ThreadViewers.layer,
  CommandOutputHub.layer,
).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-replay-" })));

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = makeTestProjectShell({
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      createdAt: now,
      updatedAt: now,
    });
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (input) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
            Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
            Stream.orDie,
          );
        },
      }),
      provideServiceOverride(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      }),
      provideServiceOverride(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      }),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater!.sequence : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("shell replay distinguishes a deletion from absent single and batch rows", () =>
  Effect.gen(function* () {
    const gone = ThreadId.make("gone");
    const reused = ThreadId.make("reused");
    const change = (
      sequence: number,
      threadId: ThreadId,
      type: "thread.deleted" | "thread.created" | "thread.archived" | "thread.metadata-updated",
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`event-${sequence}`),
        threadId,
        type,
        occurredAt: TEST_DEFAULT_DATE,
        payload: makeTestAppThread({
          id: threadId,
          deletedAt: type === "thread.deleted" ? TEST_DEFAULT_DATE : null,
        }),
      },
    });
    const replay = (events: ReadonlyArray<OrchestrationV2StoredEvent>, afterSequence = 0) => {
      const log = makeShellChangeLog();
      log.record(events);
      return subscribeOrchestrationV2Shell({
        afterSequence,
        requestCompletionMarker: true,
        acceptShellDeltas: true,
      }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        provideServiceOverride(OrchestrationEventStore.OrchestrationEventStore, {
          latestApplicationSequence: Effect.succeed(events.length),
          shellChangesAfter: (cursor) => Effect.succeed(log.changesAfter(cursor)),
        }),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getThreadShell: () => Effect.succeed(null),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: events.length,
              threads: [],
              archivedThreads: [],
            }),
        }),
      );
    };
    const deleted = change(1, gone, "thread.deleted");
    const missing = change(2, gone, "thread.metadata-updated");
    const removal = { kind: "thread.removed", location: "active", threadId: gone } as const;
    assert.deepEqual((yield* replay([deleted]))[0], { ...removal, sequence: 1, deleted: true });
    assert.deepEqual((yield* replay([deleted, missing], 1))[0], { ...removal, sequence: 2 });
    assert.deepEqual(
      yield* replay([
        deleted,
        missing,
        change(3, reused, "thread.deleted"),
        change(4, reused, "thread.created"),
        change(5, reused, "thread.archived"),
      ]),
      [
        { ...removal, sequence: 2, deleted: true },
        { ...removal, sequence: 5, threadId: reused },
        { kind: "synchronized", throughSequence: 5 },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ).pipe(Stream.orDie),
      }),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    let serializedEvents = 0;
    const rawLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ];
    for (const entry of rawLive) {
      Object.defineProperty(entry.event, "toJSON", {
        value() {
          serializedEvents += 1;
          return { ...entry.event };
        },
      });
    }
    const live = freeze(rawLive);
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        }),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.equal(serializedEvents, live.length);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "" },
  { subject: "one-time-token", extensions: "permessage-deflate" },
])("negotiates compression for $subject sessions", ({ subject, extensions }) =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(
      overrideService(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("compression-test"),
            subject,
            method: "bearer-access-token",
            scopes: [],
          }),
      }),
      overrideService(SessionStore.SessionStore, {
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
    ).pipe(Layer.provide(Layer.fresh(layerConfigSources)));
    const route = Ws.makeWsRoute(() => RpcServer.make(RpcGroup.make(), WS_RPC_SERVER_OPTIONS));
    const context = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provide(services),
      ),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
            {
              origin: "t3code://app",
            },
          ),
      ),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        }),
    );
    assert.equal(socket.extensions, extensions);
  }).pipe(Effect.scoped),
);

it.effect.each(["pending", "omit-keybindings", "expired-editors"] as const)(
  "%s editor discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const omitKeybindings = discovery === "omit-keybindings";
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("config-test"),
        overrideService(ExternalLauncher.ExternalLauncher, {
          // An expired cache answers stale at once; only the settled read sees its refresh.
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "expired-editors" ? Effect.void : Deferred.await(finishDiscovery),
              ),
              Effect.as(discovery === "expired-editors" ? [] : (["file-manager"] as const)),
            ),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("config-test").pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: omitKeybindings ? { omitKeybindings: true } : {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.deepEqual(snapshot.config.availableEditors, []);
      assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);
      const duringDiscovery = yield* settings.updateSettings({ autoUpdateProviders: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "sidebar.toggle",
      });
      yield* acknowledge;
      if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "rightPanel.toggle",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = omitKeybindings
        ? []
        : [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < expectedUpdateCount; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = yield* Queue.take(responses);
      assert.equal(resolvedEditors.type, "snapshot");
      if (resolvedEditors.type !== "snapshot") return yield* Effect.die("Missing editors");
      assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
      assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(
        resolvedEditors.config.keybindings,
        omitKeybindings ? [] : latestKeybindings.keybindings,
      );
      yield* acknowledge;
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events", () =>
  Effect.gen(function* () {
    const finishEditors = yield* Deferred.make<void>();
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerServerConfigRpcServices("config-delta-test"),
      overrideService(ExternalLauncher.ExternalLauncher, {
        resolveAvailableEditors: () =>
          Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
        resolveSettledAvailableEditors: () =>
          Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
      }),
      overrideService(ManagedProjectFolders.ManagedProjectFolders, {
        scratchRoot: Effect.succeed("/t3/scratch"),
        namedProjectsRoot: process.cwd(),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
              discard: true,
            })
          : Effect.void,
    }).pipe(
      Effect.provide(
        makeServerConfigRpcLayer("config-delta-test").pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestId = RpcMessage.RequestId("config-delta");
    const acknowledge = server.write(0, { _tag: "Ack", requestId });
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { discoveryDeltas: true },
      headers: Headers.empty,
    });

    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.equal(snapshot.config.scratchWorkspaceRoot, "/t3/scratch");
    const snapshotBytes = JSON.stringify(snapshot).length;
    yield* acknowledge;

    yield* Deferred.succeed(finishEditors, undefined);
    const editorsEvent = yield* Queue.take(responses);
    assert.deepEqual(editorsEvent, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["file-manager"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "file-explorer",
      },
    });
    yield* acknowledge;

    const deltaBytes = JSON.stringify(editorsEvent).length;
    assert.isBelow(deltaBytes, snapshotBytes * 0.25);

    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      }),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const stored = (
      sequence: number,
      event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        ...event,
      } as OrchestrationV2DomainEvent,
    });
    const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant" as const,
      text,
      attachments: [],
      streaming,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: now,
      updatedAt,
    });
    const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: itemId,
      type: "assistant_message" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: streaming ? ("running" as const) : ("completed" as const),
      title: null,
      startedAt: now,
      completedAt: streaming ? null : updatedAt,
      updatedAt,
      messageId,
      text,
      streaming,
    });
    const makeToolItem = (id: string, ordinal: number) => ({
      id: TurnItemId.make(id),
      type: "command_execution" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: "Check",
      input: "pwd",
      exitCode: 0,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      stored(1, {
        type: "message.updated",
        occurredAt: now,
        payload: makeMessage("Hel", true, now),
      }),
      stored(2, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeReplyItem("Hel", true, now),
      }),
      // Non-coalescible completed tool flushes each streaming pair immediately without timers.
      stored(3, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeToolItem("item:tool-1", 2),
      }),
      stored(4, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello", true, later),
      }),
      stored(5, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello", true, later),
      }),
      stored(6, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeToolItem("item:tool-2", 3),
      }),
      stored(7, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello!", false, later),
      }),
      stored(8, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello!", false, later),
      }),
    ];
    const collect = (acceptTextDeltas: boolean) =>
      subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        acceptDedupedBodies: true,
        ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(liveEvents),
        }),
      );

    const legacyItems = yield* collect(false);
    const deltaItems = yield* collect(true);

    assert.deepEqual(
      legacyItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      liveEvents.map((event) => ["event" as const, event.sequence]),
    );
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[3], {
      kind: "text-delta",
      sequence: 5,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
    });
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "settled reasoning keeps its final chunk as a delta before compaction, live and on replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      // Longer than the compaction threshold, so the settled body would become a preview.
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "reasoning" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: now,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
        text,
        streaming,
      });
      const events = [
        { occurredAt: now, payload: reasoning(streamedText, true, now) },
        { occurredAt: later, payload: reasoning(`${streamedText}Final tail.`, false, later) },
      ];
      const subscribe = (live: ReadonlyArray<OrchestrationV2StoredEvent>) =>
        subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          provideServiceOverride(ThreadManagement.ThreadManagementService, {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(live),
          }),
        );
      const finalDelta = (sequence: number) => ({
        kind: "text-delta" as const,
        sequence,
        target: "turn-item" as const,
        id: itemId,
        offset: streamedText.length,
        chunk: "Final tail.",
        occurredAt: later,
        done: true as const,
      });

      const liveItems = yield* subscribe(
        events.map((event, index) => ({
          sequence: index + 1,
          commandId: null,
          event: {
            id: EventId.make(`reasoning-delta:${index}`),
            threadId,
            type: "turn-item.updated" as const,
            ...event,
          },
        })),
      );
      assert.deepEqual(liveItems.at(-1), finalDelta(2));

      let lastSequence = 0;
      for (const [version, event] of events.entries()) {
        const [row] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`reasoning-replay:${version}`}, 'thread', ${threadId}, ${version}, 'turn-item.updated',
          ${DateTime.formatIso(event.occurredAt)}, 'server',
          ${JSON.stringify(event.payload)}, '{}', 2
        ) RETURNING sequence
      `;
        lastSequence = row!.sequence;
      }
      const replayItems = yield* subscribe([]);
      assert.deepEqual(replayItems.at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const t0 = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const t2 = DateTime.makeUnsafe("2026-10-13T00:00:02.000Z");
      const t3 = DateTime.makeUnsafe("2026-10-13T00:00:03.000Z");
      const t4 = DateTime.makeUnsafe("2026-10-13T00:00:04.000Z");
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant" as const,
        text,
        attachments: [],
        streaming,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: t0,
        updatedAt,
      });
      const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "assistant_message" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: t0,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
        messageId,
        text,
        streaming,
      });
      const makeToolItem = (id: string, ordinal: number, updatedAt: DateTime.Utc) => ({
        id: TurnItemId.make(id),
        type: "command_execution" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: `Check ${ordinal}`,
        input: "pwd",
        exitCode: 0,
        startedAt: updatedAt,
        completedAt: updatedAt,
        updatedAt,
      });

      let streamVersion = 0;
      const persistEvent = (
        event:
          | {
              readonly type: "message.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeMessage>;
            }
          | {
              readonly type: "turn-item.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReplyItem> | ReturnType<typeof makeToolItem>;
            },
      ) =>
        Effect.gen(function* () {
          const version = streamVersion++;
          const eventId = EventId.make(`resume-delta:${version}`);
          const [row] = yield* sql<{ sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${eventId}, 'thread', ${threadId}, ${version}, ${event.type},
              ${DateTime.formatIso(event.occurredAt)}, 'server',
              ${JSON.stringify(event.payload)}, '{}', 2
            ) RETURNING sequence
          `;
          return row!.sequence;
        });

      // Pre-drop turn: seq 1-3 already persisted, seq 4-5 arrive live as a fused text-delta before drop.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t0,
        payload: makeMessage("Hel", true, t0),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeReplyItem("Hel", true, t0),
      });
      const initialHighWater = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeToolItem("item:resume-tool-1", 2, t0),
      });
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:3"),
            threadId,
            type: "message.updated",
            occurredAt: t1,
            payload: makeMessage("Hello", true, t1),
          },
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:4"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t1,
            payload: makeReplyItem("Hello", true, t1),
          },
        },
      ];

      const provideLiveTailService = (
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence?: (afterSequence: number | undefined) => void,
      ) =>
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: (input) => {
            onAfterSequence?.(input?.afterSequence);
            const afterSequence = input?.afterSequence ?? 0;
            return Stream.fromIterable(events.filter((event) => event.sequence > afterSequence));
          },
        });

      let preDropTailAfterSequence: number | undefined;
      const preDropItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(preDropLive, (afterSequence) => {
          preDropTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(preDropTailAfterSequence, initialHighWater);

      // Persist the two pre-drop live events plus missed mid-turn events recorded while disconnected.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t1,
        payload: makeMessage("Hello", true, t1),
      });
      const dropSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t1,
        payload: makeReplyItem("Hello", true, t1),
      });
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeReplyItem("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeToolItem("item:resume-tool-2", 3, t2),
      });
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t3,
        payload: makeMessage("Hello, world", true, t3),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeReplyItem("Hello, world", true, t3),
      });
      const replayEndSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeToolItem("item:resume-tool-3", 4, t3),
      });

      // Live tail events arriving after resume completes the turn.
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-msg"),
            threadId,
            type: "message.updated",
            occurredAt: t4,
            payload: makeMessage("Hello, world!", false, t4),
          },
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-item"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t4,
            payload: makeReplyItem("Hello, world!", false, t4),
          },
        },
      ];

      let resumedTailAfterSequence: number | undefined;
      const resumedItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: dropSequence,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          resumedTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(resumedTailAfterSequence, replayEndSequence);

      // Unbroken legacy non-delta stream over the exact same sequence of events.
      let legacyTailAfterSequence: number | undefined;
      const legacyItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          legacyTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(legacyTailAfterSequence, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const initialProjection = makeEmptyThreadProjection(
        makeTestAppThread({
          id: threadId,
          projectId,
          title: "Resume delta test",
          createdAt: t0,
          updatedAt: t0,
        }),
      );
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: initialProjection,
      });

      const afterDrop = wireRoundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const preDropSyncIndex = preDropItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(preDropSyncIndex, 0);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(
        preDropItems
          .slice(preDropSyncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.sequence === dropSequence),
      );

      const afterResume = wireRoundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = wireRoundTrip(legacyItems).reduce(applyThreadStreamItem, seed);

      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      const syncIndex = resumedItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(syncIndex, 0);
      assert.isTrue(resumedItems.slice(0, syncIndex).some((item) => item.kind === "text-delta"));
      assert.isTrue(
        resumedItems
          .slice(syncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.target === "message" && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const decodeWireThreadFamily = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadFamily),
);

const seedOmittableShellThread = Effect.fn("test.seedOmittableShellThread")(function* (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const parentThreadId = input.parentThreadId ?? null;
  const baseThread = makeTestAppThread({
    id: input.id,
    projectId: input.projectId,
    title: `Thread ${input.id}`,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    worktreePath: input.worktreePath ?? null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
    createdAt: now,
    updatedAt: now,
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${input.id}:created`),
      type: "thread.created",
      threadId: input.id,
      occurredAt: now,
      payload: baseThread,
    },
  ];
  if (input.archived === true) {
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  }
  if (input.deleted === true) {
    events.push({
      id: EventId.make(`${input.id}:deleted`),
      type: "thread.deleted",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, deletedAt: now },
    });
  }
  yield* sink.write({ events });
});

// Serves getThreadFamily through RpcServer JSON wire serialization against real SQLite stores.
const makeOmittableShellWireCaller = Effect.fn("test.makeOmittableShellWireCaller")(function* () {
  const scopes = [AuthOrchestrationReadScope];
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(Ws.OrchestrationReadWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      Layer.mergeAll(
        Ws.layerOrchestrationReadWsRpc,
        RpcAuthorization.layer(scopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callOmittableShellWire")(function* (
    tag: typeof ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    payload: unknown,
  ) {
    const id = String(nextRequestId++);
    yield* write(0, { _tag: "Request", id, tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    assert.strictEqual(response._tag, "Exit");
    if (response._tag !== "Exit") throw new Error(`Unexpected RPC response: ${response._tag}`);
    assert.strictEqual(response.exit._tag, "Success");
    if (response.exit._tag !== "Success") {
      throw new Error(`RPC ${tag} failed: ${JSON.stringify(response.exit)}`);
    }
    return response.exit.value;
  });
});

it.effect(
  "getThreadFamily with compactShell and compactIds encodes active family threads compactly and excludes archived ones",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:family-compact");
      const instanceId = ProviderInstanceId.make("codex-family-instance");
      const rootId = ThreadId.make("thread:family-root");
      const activeChildId = ThreadId.make("thread:family-active-child");
      const archivedChildId = ThreadId.make("thread:family-archived-child");
      const unrelatedId = ThreadId.make("thread:unrelated-root");

      yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
      yield* seedOmittableShellThread({
        id: activeChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
      });
      yield* seedOmittableShellThread({
        id: archivedChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
        archived: true,
      });
      yield* seedOmittableShellThread({ id: unrelatedId, projectId, instanceId });

      const call = yield* makeOmittableShellWireCaller();
      const plainWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: rootId,
      })) as Record<string, unknown>;
      const compactWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: activeChildId,
        compactShell: true,
        compactIds: true,
      })) as Record<string, unknown>;

      assert.isUndefined(plainWire.compactShell);
      assert.isUndefined(plainWire.ids);
      assert.strictEqual(compactWire.compactShell, true);
      assert.isTrue(Array.isArray(compactWire.ids));
      const ids = compactWire.ids as ReadonlyArray<string>;
      assert.isTrue(ids.includes(projectId));
      assert.isTrue(ids.includes(rootId));
      assert.isTrue(ids.includes(instanceId));
      assert.isTrue(ids.includes("gpt-5.4"));
      const compactRows = compactWire.threads as ReadonlyArray<Record<string, unknown>>;
      assert.strictEqual(compactRows.length, 2);
      for (const row of compactRows) {
        assert.isFalse("runtimeMode" in row);
        assert.isFalse("interactionMode" in row);
        assert.isFalse("providerInstanceId" in row);
        assert.isFalse("archivedAt" in row);
        assert.strictEqual(typeof row.projectId, "number");
      }
      assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);

      const plainDecoded = yield* decodeWireThreadFamily(plainWire);
      const compactDecoded = yield* decodeWireThreadFamily(compactWire);
      assert.deepEqual(compactDecoded, plainDecoded);
      assert.deepEqual(
        compactDecoded.threads.map((thread) => thread.id).toSorted(),
        [activeChildId, rootId].toSorted(),
      );
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);

const serverConfigEventJsonCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigEventJson = Schema.encodeSync(serverConfigEventJsonCodec);
const decodeServerConfigEventJson = Schema.decodeUnknownSync(serverConfigEventJsonCodec);
const serverSettingsUpdateResultJsonCodec = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResultJson = Schema.encodeSync(serverSettingsUpdateResultJsonCodec);
const decodeServerSettingsUpdateResultJson = Schema.decodeUnknownSync(
  serverSettingsUpdateResultJsonCodec,
);

const compactConfigRpcs = pickWsRpcs([
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
]);
type CompactConfigRpcError = Rpc.ErrorExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;
type CompactConfigRpcSuccess = Rpc.SuccessExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;

const takeSettingsUpdateReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value === undefined || "keybindings" in value
        ? Effect.die("Expected serverUpdateSettings reply")
        : Effect.succeed(value),
    ),
  );

const takeKeybindingReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value !== undefined && "keybindings" in value
        ? Effect.succeed(value)
        : Effect.die("Expected keybinding mutation reply"),
    ),
  );

const makeCompactConfigResponseHandler =
  (
    streamQueues: ReadonlyMap<
      RpcMessage.RequestId,
      Queue.Queue<ServerConfigStreamEvent, CompactConfigRpcError>
    >,
    unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
  ) =>
  (
    response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
  ): Effect.Effect<void> => {
    if (response._tag === "Chunk") {
      const target = streamQueues.get(response.requestId);
      return target
        ? Effect.forEach(
            response.values,
            (event) => Queue.offer(target, event as ServerConfigStreamEvent),
            { discard: true },
          )
        : Effect.void;
    }
    if (response._tag === "Exit") {
      const streamTarget = streamQueues.get(response.requestId);
      if (streamTarget) {
        return response.exit._tag === "Failure"
          ? Queue.failCause(streamTarget, response.exit.cause).pipe(Effect.asVoid)
          : Queue.failCause(
              streamTarget,
              Cause.die(`Subscription ${String(response.requestId)} ended unexpectedly`),
            ).pipe(Effect.asVoid);
      }
      return response.exit._tag === "Success"
        ? Queue.offer(unaryReplies, [String(response.requestId), response.exit.value]).pipe(
            Effect.asVoid,
          )
        : Queue.failCause(unaryReplies, response.exit.cause).pipe(Effect.asVoid);
    }
    if (response._tag === "Defect") {
      const cause = Cause.die(response.defect);
      return Effect.forEach(streamQueues.values(), (queue) => Queue.failCause(queue, cause), {
        discard: true,
      }).pipe(Effect.andThen(Queue.failCause(unaryReplies, cause)), Effect.asVoid);
    }
    return Effect.void;
  };

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit RX bytes while keeping exact parity with legacy clients",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const claudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          description: "Controls reasoning depth and response latency.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "fastMode",
          label: "Fast mode",
          type: "boolean",
          currentValue: false,
          description: "Use lower-latency routing when available.",
        },
        {
          id: "contextWindow",
          label: "Context window",
          type: "select",
          currentValue: "200k",
          options: [
            { id: "200k", label: "200K", isDefault: true },
            { id: "1m", label: "1M" },
          ],
        },
      ];
      const codexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          currentValue: "medium",
          description: "Controls Codex reasoning token budget.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
        {
          id: "serviceTier",
          label: "Service tier",
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ];
      const antigravityOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "thought_level",
          label: "Thinking level",
          type: "select",
          currentValue: "medium",
          description: "Controls thinking budget for Antigravity models.",
          options: [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ];

      const makeProvider = (
        instanceId: string,
        driver: string,
        count: number,
        optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
        checkedAt = "2026-11-01T00:00:00.000Z",
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: Array.from({ length: count }, (_, index) => ({
          slug: `${driver}-model-${index}`,
          name: `${driver} Model ${index}`,
          isCustom: false,
          capabilities: { optionDescriptors },
        })),
        slashCommands: [],
        skills: [],
      });

      const initialProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 10, claudeOptions),
        makeProvider("codex", "codex", 8, codexOptions),
        makeProvider("antigravity", "antigravity", 8, antigravityOptions),
      ];
      let currentProviders = initialProviders;
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const providerSubscribed = yield* Queue.unbounded<void>();
      const providerPulled = yield* Queue.unbounded<void>();
      const legacyEvents = yield* Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const compactEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const legacyRequestId = RpcMessage.RequestId("legacy-config");
      const compactRequestId = RpcMessage.RequestId("compact-config");
      const streamQueues = new Map([
        [legacyRequestId, legacyEvents],
        [compactRequestId, compactEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("compact-config-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(() => currentProviders),
          streamChanges: Stream.unwrap(
            PubSub.subscribe(providerChanges).pipe(
              Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
              Effect.map((subscription) =>
                Stream.fromSubscription(subscription).pipe(
                  Stream.tap(() => Queue.offer(providerPulled, undefined)),
                ),
              ),
            ),
          ),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("compact-test", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: legacyRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: compactRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          providerStatusDeltas: true,
        },
        headers: Headers.empty,
      });

      const legacyBootstrap = yield* Queue.take(legacyEvents);
      const compactBootstrap = yield* Queue.take(compactEvents);
      assert.equal(legacyBootstrap.type, "snapshot");
      assert.equal(compactBootstrap.type, "compactSnapshot");
      if (legacyBootstrap.type !== "snapshot" || compactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Missing initial bootstrap snapshots");
      }

      const legacyBootstrapWire = JSON.stringify(encodeServerConfigEventJson(legacyBootstrap));
      const compactBootstrapWire = JSON.stringify(encodeServerConfigEventJson(compactBootstrap));
      const decodedCompactBootstrap = decodeServerConfigEventJson(JSON.parse(compactBootstrapWire));
      assert.equal(decodedCompactBootstrap.type, "compactSnapshot");
      if (decodedCompactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected compactSnapshot after wire round-trip");
      }
      assert.deepEqual(decodedCompactBootstrap.config.keybindings, []);
      assert.equal(decodedCompactBootstrap.config.keybindingsOverridesOnly, true);
      assert.equal(
        Object.keys(decodedCompactBootstrap.config.modelCapabilityProfiles ?? {}).length,
        3,
      );
      assert.isDefined(decodedCompactBootstrap.config.sparseSettings);
      assert.equal(decodedCompactBootstrap.config.sparseSettings?.idleCompaction, "onReturn");
      assert.isAtMost(Object.keys(decodedCompactBootstrap.config.sparseSettings ?? {}).length, 3);

      const expandedBootstrap = {
        ...expandCompactServerConfig(decodedCompactBootstrap.config),
        keybindings: mergeWithDefaultKeybindings(decodedCompactBootstrap.config.keybindings),
      };
      const { serverTime: _expandedServerTime, ...expandedWithoutTime } = expandedBootstrap;
      const { serverTime: _legacyServerTime, ...legacyWithoutTime } = legacyBootstrap.config;
      assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
      assert.isAtMost(
        Buffer.byteLength(compactBootstrapWire),
        Buffer.byteLength(legacyBootstrapWire) * 0.3,
      );

      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-legacy"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: {} },
        headers: Headers.empty,
      });
      const legacyReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent = yield* Queue.take(legacyEvents);
      const compactSettingsEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-compact"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const compactReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent2 = yield* Queue.take(legacyEvents);
      const compactSettingsEvent2 = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacySettingsEvent.type, "settingsUpdated");
      assert.equal(compactSettingsEvent.type, "settingsPatched");
      assert.equal(legacySettingsEvent2.type, "settingsUpdated");
      assert.equal(compactSettingsEvent2.type, "settingsPatched");
      if (
        legacySettingsEvent.type !== "settingsUpdated" ||
        compactSettingsEvent.type !== "settingsPatched" ||
        legacySettingsEvent2.type !== "settingsUpdated" ||
        compactSettingsEvent2.type !== "settingsPatched"
      ) {
        return yield* Effect.die("Expected settings update events");
      }

      const afterFirstPatch = applyServerSettingsWirePatch(
        expandedBootstrap.settings,
        compactSettingsEvent.payload,
      );
      assert.deepEqual(afterFirstPatch, legacySettingsEvent.payload.settings);
      const afterSecondPatch = applyServerSettingsWirePatch(
        afterFirstPatch,
        compactSettingsEvent2.payload,
      );
      assert.deepEqual(afterSecondPatch, legacySettingsEvent2.payload.settings);

      const legacyFirstReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacyReplyValue),
      );
      assert.isUndefined((JSON.parse(legacyFirstReplyWire) as Record<string, unknown>)._tag);
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(legacyFirstReplyWire)),
        legacySettingsEvent.payload.settings,
      );

      // Encode an unmarked full reply for the same second edit so the size ratio isolates compaction.
      const legacyReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacySettingsEvent2.payload.settings),
      );
      assert.isUndefined((JSON.parse(legacyReplyWire) as Record<string, unknown>)._tag);
      const compactReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(compactReplyValue),
      );
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
        legacySettingsEvent2.payload.settings,
      );

      const legacyEditRxBytes =
        Buffer.byteLength(legacyReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent2)));
      const compactEditRxBytes =
        Buffer.byteLength(compactReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent2)));
      assert.isAtMost(compactEditRxBytes, legacyEditRxBytes * 0.25);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-kb"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+d",
          command: "sidebar.toggle",
          when: "false",
          replace: { key: "mod+b", command: "sidebar.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const upsertReply = yield* takeKeybindingReply(unaryReplies);
      const legacyKbEvent = yield* Queue.take(legacyEvents);
      const compactKbEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacyKbEvent.type, "keybindingsUpdated");
      assert.equal(compactKbEvent.type, "keybindingsUpdated");
      if (
        legacyKbEvent.type !== "keybindingsUpdated" ||
        compactKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected keybindingsUpdated");
      }
      assert.equal(compactKbEvent.payload.keybindings.length, 1);
      assert.equal(compactKbEvent.payload.overridesOnly, true);
      assert.deepEqual(upsertReply.keybindings, compactKbEvent.payload.keybindings);
      assert.equal(upsertReply.overridesOnly, true);
      assert.equal(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.deepEqual(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).filter(
          (rule) => rule.command === "sidebar.toggle",
        ),
        legacyKbEvent.payload.keybindings.filter((rule) => rule.command === "sidebar.toggle"),
      );

      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      const updatedProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 11, claudeOptions, "2026-11-01T00:05:00.000Z"),
        initialProviders[1]!,
        initialProviders[2]!,
      ];
      currentProviders = updatedProviders;
      yield* PubSub.publish(providerChanges, updatedProviders);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");

      const legacyProviderEvent = yield* Queue.take(legacyEvents);
      const compactProviderEvent = yield* Queue.take(compactEvents);
      assert.equal(legacyProviderEvent.type, "providerStatuses");
      assert.equal(compactProviderEvent.type, "providerStatusDeltas");
      if (
        legacyProviderEvent.type !== "providerStatuses" ||
        compactProviderEvent.type !== "providerStatusDeltas"
      ) {
        return yield* Effect.die("Expected provider status events");
      }
      assert.isDefined(compactProviderEvent.payload.modelCapabilityProfiles);
      const expandedDeltaProviders = applyServerProviderDeltas(
        expandedBootstrap.providers,
        expandProviderModelCapabilities(
          compactProviderEvent.payload.providers,
          compactProviderEvent.payload.modelCapabilityProfiles,
        ),
      );
      assert.deepEqual(expandedDeltaProviders, legacyProviderEvent.payload.providers);

      yield* server.write(0, { _tag: "Interrupt", requestId: legacyRequestId, interruptors: [] });
      yield* server.write(0, { _tag: "Interrupt", requestId: compactRequestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

it.effect(
  "falls back to full settings and keybindings when defaults digests are missing or mismatched",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const sharedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ];
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-01T00:00:00.000Z",
          models: [
            {
              slug: "claude-a",
              name: "Claude A",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
            {
              slug: "claude-b",
              name: "Claude B",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];

      const missingEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const mismatchedEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const missingRequestId = RpcMessage.RequestId("missing-digest-config");
      const mismatchedRequestId = RpcMessage.RequestId("mismatched-digest-config");
      const streamQueues = new Map([
        [missingRequestId, missingEvents],
        [mismatchedRequestId, mismatchedEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("digest-mismatch-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(providers),
          streamChanges: Stream.never,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("digest-mismatch", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: missingRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          sparseSettings: true,
        },
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: mismatchedRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });

      const missingBootstrap = yield* Queue.take(missingEvents);
      const mismatchedBootstrap = yield* Queue.take(mismatchedEvents);
      assert.equal(missingBootstrap.type, "snapshot");
      assert.equal(mismatchedBootstrap.type, "compactSnapshot");
      if (missingBootstrap.type !== "snapshot" || mismatchedBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected fallback bootstrap events");
      }
      assert.deepEqual(missingBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.isUndefined(mismatchedBootstrap.config.keybindingsOverridesOnly);
      assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
      assert.deepEqual(mismatchedBootstrap.config.settings, missingBootstrap.config.settings);
      assert.isDefined(mismatchedBootstrap.config.modelCapabilityProfiles);

      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-missing-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { promptSuggestionsEnabled: false }, sparseResult: true },
        headers: Headers.empty,
      });
      const missingUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-mismatched-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });
      const mismatchedUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent2 = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent2 = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingSettingsEvent.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent.type, "settingsUpdated");
      assert.equal(missingSettingsEvent2.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent2.type, "settingsUpdated");

      const missingReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(missingUpdateReply)),
      ) as Record<string, unknown>;
      const mismatchedReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(mismatchedUpdateReply)),
      ) as Record<string, unknown>;
      assert.isUndefined(missingReplyWire._tag);
      assert.isUndefined(mismatchedReplyWire._tag);
      assert.equal(missingReplyWire.promptSuggestionsEnabled, false);
      assert.equal(mismatchedReplyWire.enableProviderUpdateChecks, false);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-mismatched-digest"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+alt+y",
          command: "sidebar.toggle",
          replace: { key: "mod+b", command: "sidebar.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
        },
        headers: Headers.empty,
      });
      const upsertResult = yield* takeKeybindingReply(unaryReplies);
      const missingKbEvent = yield* Queue.take(missingEvents);
      const mismatchedKbEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingKbEvent.type, "keybindingsUpdated");
      assert.equal(mismatchedKbEvent.type, "keybindingsUpdated");
      if (
        missingKbEvent.type !== "keybindingsUpdated" ||
        mismatchedKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected full keybindingsUpdated events");
      }
      assert.isUndefined(missingKbEvent.payload.overridesOnly);
      assert.isUndefined(mismatchedKbEvent.payload.overridesOnly);
      assert.equal(missingKbEvent.payload.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);
      assert.equal(
        mismatchedKbEvent.payload.keybindings.length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.isUndefined(upsertResult.overridesOnly);
      assert.equal(upsertResult.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);

      yield* server.write(0, { _tag: "Interrupt", requestId: missingRequestId, interruptors: [] });
      yield* server.write(0, {
        _tag: "Interrupt",
        requestId: mismatchedRequestId,
        interruptors: [],
      });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

const targetedProjectionRpcs = pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.getThreadProjection]);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and keeps full legacy reads working",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const threadId = ThreadId.make("thread-targeted-projection");
      const projectId = ProjectId.make("project-targeted-projection");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const thread = makeTestAppThread({
        id: threadId,
        projectId,
        title: "Targeted",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
        runtimeMode: "full-access",
        createdAt: now,
        updatedAt: now,
      });
      const session: OrchestrationV2ProviderSession = {
        id: ProviderSessionId.make("session-targeted"),
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        status: "ready",
        cwd: "/workspace/targeted",
        model: "claude-sonnet-4-5",
        capabilities: {
          sessions: {
            supportsMultipleProviderThreadsPerSession: false,
            supportsModelSwitchInSession: false,
            supportsProviderSwitchingViaHandoff: false,
            supportsRuntimeModeSwitchInSession: false,
            pendingRequestsSurviveRestart: false,
          },
          threads: {
            canCreateEmptyThread: false,
            canReadThreadSnapshot: false,
            canRollbackThread: false,
            canForkThread: false,
            canForkFromTurn: false,
            canForkFromSubagentThread: false,
            exposesNativeThreadId: false,
          },
          turns: {
            exposesNativeTurnId: false,
            emitsTurnStarted: false,
            emitsTurnCompleted: false,
            supportsInterrupt: false,
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: false,
            supportsQueuedMessages: false,
            terminalStatusQuality: "none",
          },
          streaming: {
            streamsAssistantText: false,
            streamsReasoning: false,
            streamsToolOutput: false,
            streamsPlanText: false,
            emitsMessageCompleted: false,
          },
          tools: {
            exposesToolItemIds: false,
            emitsToolStarted: false,
            emitsToolCompleted: false,
            emitsToolOutput: false,
            supportsMcpTools: false,
            supportsDynamicToolCallbacks: false,
          },
          approvals: {
            supportsCommandApproval: false,
            supportsFileReadApproval: false,
            supportsFileChangeApproval: false,
            supportsApplyPatchApproval: false,
            approvalsHaveNativeRequestIds: false,
            approvalCallbacksAreLiveOnly: false,
            approvalsCanOriginateFromSubagents: false,
          },
          planning: {
            emitsPlanUpdated: false,
            emitsTodoList: false,
            emitsProposedPlan: false,
            supportsStructuredQuestions: false,
            planDeltasHaveItemIds: false,
          },
          subagents: {
            supportsSubagents: false,
            exposesSubagentThreadIds: false,
            emitsSubagentLifecycle: false,
            canWaitForSubagents: false,
            canCloseSubagents: false,
            canForkSubagentThread: false,
          },
          context: {
            acceptsSystemContext: false,
            acceptsDeveloperContext: false,
            acceptsSyntheticUserContext: false,
            canGenerateSummaries: false,
            canConsumeHandoffSummaries: false,
            supportsDeltaHandoff: false,
            supportsFullThreadHandoff: false,
            maxRecommendedHandoffChars: null,
          },
          checkpointing: {
            appCanCheckpointFilesystem: false,
            supportsNestedCheckpointScopes: false,
            providerCanRollbackConversation: false,
            providerRollbackReturnsSnapshot: false,
            providerCanReadConversationSnapshot: false,
          },
          identity: {
            nativeThreadIds: "none",
            nativeTurnIds: "none",
            nativeItemIds: "none",
            nativeRequestIds: "none",
          },
          runtimePolicy: { enforcement: "client-boundary" },
        },
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const subagentA: OrchestrationV2Subagent = {
        id: NodeId.make("subagent-a"),
        threadId,
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "First",
        title: null,
        model: null,
        result: null,
        status: "running",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const subagentB: OrchestrationV2Subagent = {
        ...subagentA,
        id: NodeId.make("subagent-b"),
        prompt: "Second",
      };
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("scope-root"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/workspace/targeted",
        createdAt: now,
      };
      const checkpoint: OrchestrationV2Checkpoint = {
        id: CheckpointId.make("checkpoint-1"),
        threadId,
        scopeId: scope.id,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/t3/1"),
        status: "ready",
        files: [{ path: "src/index.ts", kind: "modified", additions: 10, deletions: 2 }],
        capturedAt: now,
      };
      const messageId = MessageId.make("msg-1");
      const userTurnItem = {
        createdBy: "user",
        creationSource: "web",
        id: TurnItemId.make("item-msg-1"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: "Heavy history message",
        attachments: [],
      } as const;
      const checkpointTurnItem = {
        createdBy: "system",
        creationSource: "server",
        id: TurnItemId.make("item-checkpoint-1"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "checkpoint",
        checkpointId: checkpoint.id,
        scopeId: scope.id,
        files: checkpoint.files,
      } as const;
      const fullProjection: OrchestrationV2ThreadProjection = {
        thread,
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [subagentA, subagentB],
        providerSessions: [session],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [
          {
            createdBy: "user",
            creationSource: "web",
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Heavy history message",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        ],
        plans: [],
        turnItems: [userTurnItem, checkpointTurnItem],
        checkpointScopes: [scope],
        checkpoints: [checkpoint],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: userTurnItem.id,
            item: userTurnItem,
          },
          {
            position: 1,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: checkpointTurnItem.id,
            item: checkpointTurnItem,
          },
        ],
        updatedAt: now,
      };
      const recordCalls: Array<{
        readonly fields: ReadonlyArray<string>;
        readonly filter: unknown;
      }> = [];
      let snapshotWindowCalls = 0;
      const deletedThreadId = ThreadId.make("thread-targeted-deleted");

      const services = overrideService(ThreadManagement.ThreadManagementService, {
        getThreadRecords: (requestedThreadId, fields, filter) =>
          Effect.sync(() => {
            recordCalls.push({ fields, filter });
            return requestedThreadId === deletedThreadId
              ? {
                  ...fullProjection,
                  thread: { ...thread, id: deletedThreadId, deletedAt: now },
                }
              : fullProjection;
          }),
        getThreadSnapshotWindow: () =>
          Effect.sync(() => {
            snapshotWindowCalls += 1;
            return {
              schemaVersion: 1,
              snapshotSequence: 1,
              projection: fullProjection,
              historyCursor: null,
              hasMoreHistory: false,
              latestLocalTurnOrdinal: null,
            };
          }),
      });
      const client = yield* RpcTest.makeClient(targetedProjectionRpcs).pipe(
        Effect.provide(
          Ws.layerOrchestrationReadWsRpc.pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        ),
      );

      const sessionsOnly = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["providerSessions"],
      });
      assert.deepEqual(
        sessionsOnly.providerSessions.map((entry) => entry.id),
        [session.id],
      );
      assert.deepEqual(sessionsOnly.messages, []);
      assert.deepEqual(sessionsOnly.checkpoints, []);

      const singleSubagent = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["subagents"],
        subagentId: subagentB.id,
      });
      assert.deepEqual(
        singleSubagent.subagents.map((entry) => entry.id),
        [subagentB.id],
      );
      assert.deepEqual(singleSubagent.providerSessions, []);

      const expectedFilesTotal = { count: 1, additions: 10, deletions: 2 };
      const checkpointsLight = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["checkpoints", "checkpointScopes"],
        omitCheckpointFiles: true,
      });
      assert.deepEqual(
        checkpointsLight.checkpoints.map((entry) => [entry.id, entry.files, entry.filesTotal]),
        [[checkpoint.id, [], expectedFilesTotal]],
      );
      assert.deepEqual(
        checkpointsLight.checkpointScopes.map((entry) => entry.id),
        [scope.id],
      );
      assert.equal(snapshotWindowCalls, 0);
      assert.deepEqual(recordCalls, [
        { fields: ["providerSessions"], filter: undefined },
        { fields: ["subagents"], filter: { subagentIds: [subagentB.id] } },
        { fields: ["checkpoints", "checkpointScopes"], filter: undefined },
      ]);

      const deletedError = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: deletedThreadId,
        fields: [],
      }).pipe(Effect.flip);
      assert.strictEqual(deletedError._tag, "OrchestrationV2GetThreadProjectionError");

      const transcriptSlice = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["runs", "providerThreads", "turnItems"],
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 1);
      assert.deepEqual(transcriptSlice.messages, []);
      assert.deepEqual(transcriptSlice.checkpoints, []);
      assert.deepEqual(transcriptSlice.providerSessions, []);
      const slicedCheckpointItem = transcriptSlice.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      assert.deepEqual(slicedCheckpointItem?.files, []);
      assert.deepEqual(slicedCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(slicedCheckpointItem?.filesOmitted, true);

      const legacyFull = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
      });
      assert.equal(snapshotWindowCalls, 2);
      assert.equal(legacyFull.messages.length, 1);
      const legacyFullCheckpointItem = legacyFull.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const legacyFullVisibleCheckpointItem = legacyFull.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyFull.checkpoints[0]?.files.length,
          legacyFullCheckpointItem?.files.length,
          legacyFullVisibleCheckpointItem?.type === "checkpoint"
            ? legacyFullVisibleCheckpointItem.files.length
            : -1,
        ],
        [1, 1, 1],
      );

      const legacyWithoutCheckpointFiles = yield* client[
        ORCHESTRATION_V2_WS_METHODS.getThreadProjection
      ]({
        threadId,
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 3);
      assert.equal(legacyWithoutCheckpointFiles.messages.length, 1);
      const omittedTurnCheckpointItem = legacyWithoutCheckpointFiles.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const omittedVisibleCheckpointItem = legacyWithoutCheckpointFiles.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyWithoutCheckpointFiles.checkpoints[0]?.files.length,
          omittedTurnCheckpointItem?.files.length,
          omittedVisibleCheckpointItem?.type === "checkpoint"
            ? omittedVisibleCheckpointItem.files.length
            : -1,
        ],
        [0, 0, 0],
      );
      assert.deepEqual(legacyWithoutCheckpointFiles.checkpoints[0]?.filesTotal, expectedFilesTotal);
      assert.deepEqual(omittedTurnCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(omittedTurnCheckpointItem?.filesOmitted, true);
      assert.strictEqual(omittedVisibleCheckpointItem?.type, "checkpoint");
      if (omittedVisibleCheckpointItem?.type === "checkpoint") {
        assert.deepEqual(omittedVisibleCheckpointItem.filesTotal, expectedFilesTotal);
        assert.strictEqual(omittedVisibleCheckpointItem.filesOmitted, true);
      }
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);
