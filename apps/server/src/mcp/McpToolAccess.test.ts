import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderThreadId,
  RunId,
  RuntimeMode,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project:mcp-test");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const supervisedThreadId = ThreadId.make("thread:supervised");
const planThreadId = ThreadId.make("thread:plan");
const fullAccessThreadId = ThreadId.make("thread:full-access");
const endedThreadId = ThreadId.make("thread:ended");
const backgroundThreadId = ThreadId.make("thread:background");
const oldProviderThreadId = ThreadId.make("thread:old-provider-background");
const archivedThreadId = ThreadId.make("thread:archived-background");
const unknownOwnerThreadId = ThreadId.make("thread:unknown-background-owner");

const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  options: {
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly archivedAt?: DateTime.Utc | null;
  } = {},
) =>
  projections.apply({
    id: EventId.make(`thread:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: EPOCH,
    payload: {
      ...McpToolAccessTestkit.idleThreadProjection({
        ...McpToolAccessTestkit.liveThreadShell(threadId, options),
        projectId,
      }).thread,
      archivedAt: options.archivedAt ?? null,
    },
  });

const seedRun = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  status: "running" | "completed",
) => {
  const runId = RunId.make(`run:${threadId}`);
  return projections.apply({
    id: EventId.make(`run-${status}:${threadId}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: EPOCH,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: codexInstanceId,
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`msg:${threadId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: EPOCH,
      startedAt: EPOCH,
      completedAt: status === "completed" ? EPOCH : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
};

const seedBackgroundProviderSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    const driver = ProviderDriverKind.make(
      providerInstanceId === claudeInstanceId ? "claudeAgent" : "codex",
    );
    yield* projections.apply({
      id: EventId.make(`provider-thread:${threadId}`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: EPOCH,
      payload: {
        id: ProviderThreadId.make(`provider-thread:${threadId}`),
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "task:background", kind: "subagent" }],
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    });
  });

const seedUnknownOwnerSubagent = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    yield* seedRun(projections, threadId, "completed");
    yield* projections.apply({
      id: EventId.make(`turn-item:${threadId}`),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make(`run:${threadId}`),
      occurredAt: EPOCH,
      payload: {
        id: TurnItemId.make(`item:${threadId}`),
        threadId,
        runId: RunId.make(`run:${threadId}`),
        nodeId: NodeId.make(`node:${threadId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: EPOCH,
        completedAt: null,
        updatedAt: EPOCH,
        type: "subagent",
        subagentId: NodeId.make(`subagent:${threadId}`),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        origin: "provider_native",
        prompt: "Background check",
        childThreadId: null,
        result: null,
      },
    });
  });

const makeSeededThreadsLayer = () => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-tool-access-",
    name: "mcp-tool-access",
  });
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* seedThread(projections, supervisedThreadId, { runtimeMode: "approval-required" });
      yield* seedRun(projections, supervisedThreadId, "running");

      yield* seedThread(projections, planThreadId, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      yield* seedRun(projections, planThreadId, "running");

      yield* seedThread(projections, fullAccessThreadId);
      yield* seedRun(projections, fullAccessThreadId, "running");

      yield* seedThread(projections, endedThreadId);

      yield* seedThread(projections, backgroundThreadId);
      yield* seedBackgroundProviderSubagent(projections, backgroundThreadId, codexInstanceId);

      yield* seedThread(projections, oldProviderThreadId);
      yield* seedBackgroundProviderSubagent(projections, oldProviderThreadId, claudeInstanceId);

      yield* seedThread(projections, archivedThreadId, { archivedAt: EPOCH });
      yield* seedBackgroundProviderSubagent(projections, archivedThreadId, codexInstanceId);

      yield* seedThread(projections, unknownOwnerThreadId);
      yield* seedUnknownOwnerSubagent(projections, unknownOwnerThreadId);
    }),
  );
  return seed.pipe(Layer.provideMerge(layerBase));
};

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  capabilities: new Set(),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(
  Tool.make("reads", probe),
  Tool.make("acts_as_caller", probe),
  Tool.make("writes_settings", probe),
);
const ran = Effect.succeed({ ran: "ran" });
const probeHandlers: McpToolAccess.Handlers<typeof ProbeToolkit.tools> = {
  reads: McpToolAccess.reads(() => ran),
  acts_as_caller: McpToolAccess.actsAsCaller(() => ran),
  writes_settings: McpToolAccess.writesSettings(() => ran),
};
const layerProbeHandlers = McpToolAccess.toLayer(ProbeToolkit, probeHandlers);

const unchecked = () => ran;

// `@ts-expect-error` fails the build if one ever compiles. Never called.
export const refusedAtCompileTime = () => {
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a handler that skips its declaration
    reads: unchecked,
  });
  McpToolAccess.toLayer(ProbeToolkit, {
    ...probeHandlers,
    // @ts-expect-error a declaration's fields copied onto an unchecked handler
    reads: Object.assign(
      unchecked,
      McpToolAccess.reads(() => ran),
    ),
  });
  // @ts-expect-error a declaration built outside McpToolAccess
  McpToolAccess.Declaration.make(unchecked);
  // @ts-expect-error a declaration constructed directly
  new McpToolAccess.Declaration(unchecked); // oxlint-disable-line eslint/no-new -- This type-contract test checks direct construction.
  // @ts-expect-error a handlers layer built outside McpToolAccess
  McpToolAccess.HandlersLayer.make(Layer.empty);
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- never-called compile-time probe; the registration's inferred error type is irrelevant
  McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    // @ts-expect-error a handlers layer that skipped `McpToolAccess.toLayer`
    ProbeToolkit.toLayer({
      reads: unchecked,
      acts_as_caller: unchecked,
      writes_settings: unchecked,
    }),
  );
};

const probeServer = () =>
  McpHttpServer.toolkitRegistration(ProbeToolkit, layerProbeHandlers).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(makeSeededThreadsLayer()),
  );

const decodeOutcome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([Schema.Struct({ ran: Schema.String }), Schema.Struct({ code: Schema.String })]),
  ),
);

const call = (
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      decodeOutcome(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((outcome) => ("code" in outcome ? outcome.code : outcome.ran)),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const supervised = threadCaller(supervisedThreadId);
const plan = threadCaller(planThreadId);
const fullAccess = threadCaller(fullAccessThreadId);
const ended = threadCaller(endedThreadId);
const background = threadCaller(backgroundThreadId);
const oldProviderBackground = threadCaller(oldProviderThreadId);
const archivedBackground = threadCaller(archivedThreadId);
const unknownOwnerBackground = threadCaller(unknownOwnerThreadId);
const mismatchedProvider = {
  ...background,
  thread: { ...background.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
};

it.layer(probeServer())("tool access", (it) => {
  it.effect.each([
    ["reads", ended, "ran"],

    ["acts_as_caller", supervised, "ran"],
    ["acts_as_caller", ended, "capability_denied"],
    ["acts_as_caller", background, "ran"],
    ["acts_as_caller", oldProviderBackground, "capability_denied"],
    ["acts_as_caller", mismatchedProvider, "capability_denied"],
    ["acts_as_caller", archivedBackground, "capability_denied"],
    ["acts_as_caller", unknownOwnerBackground, "capability_denied"],

    ["writes_settings", fullAccess, "ran"],
    ["writes_settings", supervised, "capability_denied"],
    ["writes_settings", plan, "capability_denied"],
    ["writes_settings", ended, "capability_denied"],
  ] as const)("%s", ([tool, scope, outcome]) =>
    Effect.gen(function* () {
      expect(yield* call(tool, scope), scope.requestNamespace).toBe(outcome);
    }),
  );

  it.effect("runs two history reads at a time, so a burst leaves SQLite readers for the UI", () =>
    Effect.gen(function* () {
      let running = 0;
      let mostRunning = 0;
      const HistoryToolkit = Toolkit.make(Tool.make("reads", probe));
      const built = yield* HistoryToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(
            McpToolAccess.toLayer(HistoryToolkit, {
              reads: McpToolAccess.readsHistory(() =>
                Effect.gen(function* () {
                  mostRunning = Math.max(mostRunning, ++running);
                  // Every caller that got in is counted before the first one leaves.
                  yield* Effect.yieldNow;
                  running--;
                  return { ran: "ran" };
                }),
              ),
            }),
          ),
        ),
      );
      yield* Effect.forEach(
        Array.from({ length: 6 }),
        () => built.handle("reads", {}).pipe(Stream.unwrap, Stream.runDrain),
        { concurrency: "unbounded", discard: true },
      );
      expect(mostRunning).toBe(2);
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccess)),
  );
});
