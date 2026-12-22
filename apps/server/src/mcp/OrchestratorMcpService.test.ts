import { expect, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  SECRET_REQUEST_UNSAVED_NOTE,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const encodeThreadRead = Schema.encodeEffect(OrchestratorMcpThreadReadResult);
const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const childThreadId = ThreadId.make("thread-mcp-orchestrator-child");
const activeRunId = RunId.make("run-mcp-active");
const cancelledRunId = RunId.make("run-mcp-cancelled");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  capabilities: new Set(),
  issuedAt: 1,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-activity-test-",
  name: "mcp-activity-test",
});

const layerService = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            ...threads,
          }),
        ),
      ),
    ),
  );

function makeShell(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId?: ProjectId;
  readonly creationSource?: OrchestrationV2ThreadShell["creationSource"];
  readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly activeRunId?: RunId | null;
}): OrchestrationV2ThreadShell {
  return {
    ...liveThreadShell(input.threadId, {
      activeRunId: input.activeRunId ?? null,
    }),
    projectId: input.projectId ?? projectId,
    title: input.title,
    createdBy: "user",
    creationSource: input.creationSource ?? "mcp",
    providerInstanceId: parentInstanceId,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: input.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    status: input.status ?? "running",
    latestRunId: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProjection(
  shell: OrchestrationV2ThreadShell,
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    ...idleThreadProjection(shell),
    ...overrides,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly threadId?: ThreadId;
  readonly rootNodeId?: NodeId | null;
  readonly activeAttemptId?: RunAttemptId | null;
}): OrchestrationV2Run {
  return {
    id: input.id,
    threadId: input.threadId ?? parentThreadId,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: parentInstanceId,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${input.id}`),
    rootNodeId: input.rootNodeId ?? null,
    activeAttemptId: input.activeAttemptId ?? null,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeTimelineRow(input: {
  readonly position: number;
  readonly visibility: "local" | "inherited";
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly title: string | null;
  readonly content:
    | string
    | { readonly input: string; readonly output: string }
    | { readonly messageId: MessageId; readonly text: string };
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: input.visibility,
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      ...(typeof input.content === "string"
        ? { type: "reasoning" as const, text: input.content, streaming: false }
        : "input" in input.content
          ? { type: "command_execution" as const, ...input.content }
          : {
              type: "user_message" as const,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
              ...input.content,
            }),
      status: "completed",
      title: input.title,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeDynamicToolTimelineRow(input: {
  readonly position: number;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolOutput: unknown;
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: "local",
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      type: "dynamic_tool",
      status: "completed",
      title: null,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolOutput,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeSecretRequestItem(input: {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly secretStatus: "pending" | "saved" | "declined" | "cancelled";
}): OrchestrationV2TurnItem {
  return {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: taskId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "secret_request",
    status: input.secretStatus === "pending" ? "pending" : "completed",
    title: null,
    label: "Secret",
    reason: "Test",
    secretStatus: input.secretStatus,
    startedAt: now,
    completedAt: input.secretStatus === "pending" ? null : now,
    updatedAt: now,
  };
}

it.layer(layerBase)("OrchestratorMcpService activity", (it) => {
  it.effect("readThread matches shell status and latestRunId", () =>
    Effect.gen(function* () {
      let callerUnavailable = false;
      let shellState: Pick<
        OrchestrationV2ThreadShell,
        "status" | "latestRunId" | "activeRunId" | "activityRunStatus"
      > = {
        status: "running",
        latestRunId: activeRunId,
        activeRunId,
        activityRunStatus: "running",
      };
      const earlierRunId = RunId.make("run-mcp-earlier");
      let pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"] = [
        {
          taskId: "task-subagent",
          runId: earlierRunId,
          kind: "subagent",
          parentTaskId: "task-parent",
          providerInstanceId: parentInstanceId,
          childThreadId,
        },
        { taskId: "legacy", kind: "command" },
      ];
      const baseParentShell = makeShell({ threadId: parentThreadId, title: "Parent" });
      let currentRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
        makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
      ];
      const currentProjection = () => makeProjection(baseParentShell, { runs: currentRuns });

      const layer = layerService({
        getTimelinePage: () =>
          Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
        getThreadRecords: (threadId) =>
          callerUnavailable
            ? Effect.fail(
                new Orchestrator.OrchestratorProjectionError({
                  threadId,
                  cause: "Caller unavailable",
                }),
              )
            : threadId === parentThreadId
              ? Effect.sync(currentProjection)
              : Effect.die(`unexpected thread ${threadId}`),
        getThreadShell: (threadId) =>
          callerUnavailable
            ? Effect.die("A failed caller read must not reach the target")
            : Effect.succeed(
                threadId === parentThreadId
                  ? {
                      ...baseParentShell,
                      ...shellState,
                      pinnedAt: now,
                      pendingBackgroundTasks,
                    }
                  : null,
              ),
        getProjectThreadRecords: (input) =>
          input.threadId === parentThreadId
            ? Effect.sync(currentProjection)
            : Effect.die(`unexpected thread ${input.threadId}`),
        getRunCount: () => Effect.sync(() => currentRuns.length),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.readThread(makeScope(), { threadId: parentThreadId });
        expect(result.thread.status).toBe("running");
        expect(result.thread.latestRunId).toBe(activeRunId);
        expect(result.thread.activeRunId).toBe(activeRunId);
        expect(result.recentRuns.map((run) => run.ordinal)).toEqual([2]);
        expect(result.thread.pinned).toBe(true);
        const encoded = yield* encodeThreadRead(result);
        expect(encoded.thread.pendingBackgroundTasks).toEqual([
          { taskId: "task-subagent", runId: earlierRunId, kind: "subagent", childThreadId },
          { taskId: "legacy", kind: "command" },
        ]);
        currentRuns = [
          makeRun({ id: activeRunId, ordinal: 1, status: "waiting" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ];
        shellState = {
          status: "waiting",
          latestRunId: activeRunId,
          activeRunId: null,
          activityRunStatus: "waiting",
        };
        const waitingRun = yield* service.readThread(makeScope(), { threadId: parentThreadId });
        expect(waitingRun.thread.status).toBe("waiting");
        expect(waitingRun.thread.latestRunId).toBe(activeRunId);
        expect(waitingRun.thread.activeRunId).toBe(activeRunId);

        currentRuns = [
          makeRun({ id: activeRunId, ordinal: 1, status: "completed" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ];
        shellState = {
          status: "completed",
          latestRunId: activeRunId,
          activeRunId: null,
          activityRunStatus: null,
        };
        const awaiting = yield* service.readThread(makeScope(), { threadId: parentThreadId });
        expect(awaiting.thread.status).toBe("waiting");
        expect(awaiting.thread.latestRunId).toBe(activeRunId);

        currentRuns = [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })];
        shellState = {
          status: "failed",
          latestRunId: activeRunId,
          activeRunId: null,
          activityRunStatus: null,
        };
        const failed = yield* service.readThread(makeScope(), { threadId: parentThreadId });
        expect(failed.thread.status).toBe("failed");

        currentRuns = [makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" })];
        shellState = {
          status: "completed",
          latestRunId: activeRunId,
          activeRunId: null,
          activityRunStatus: null,
        };
        // An unawaited command (a dev server) does not hold the thread once its turn ends.
        pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
        const released = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          runLimit: 1,
        });
        expect(released.thread.status).toBe("completed");
        expect(released.thread.latestRunId).toBe(activeRunId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("readThread preserves emoji and pages the user reply before quoted excerpts", () =>
    Effect.gen(function* () {
      const replyId = TurnItemId.make("reply");
      const quotes = ["春", "夏", "秋"].map((season) => {
        const text = season.repeat(200);
        return serializeAssistantCitation({
          version: 1,
          environmentId,
          threadId: parentThreadId,
          messageId: MessageId.make(`answer-${season}`),
          text,
          start: 0,
          end: text.length,
          prefix: "",
          suffix: "",
        });
      });
      const reply = `読む順番は${quotes.join("、")}です。冬も追加してください。`;
      const text = "a😀bc";
      const itemId = TurnItemId.make("turn-item-mcp-reasoning");
      const webhookToolItemId = TurnItemId.make("turn-item-mcp-webhook-tool");
      const webhookToken = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY1234";
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [
          ...Array.from({ length: 5 }, (_, index) =>
            makeRun({
              id: RunId.make(`run-mcp-compact-${index + 1}`),
              ordinal: index + 1,
              status: "completed",
            }),
          ),
          makeRun({ id: activeRunId, ordinal: 6, status: "running" }),
        ],
      });
      const rows: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]> = [
        makeTimelineRow({
          position: 0,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: itemId,
          runId: activeRunId,
          title: null,
          content: text,
        }),
        ...Array.from({ length: 11 }, (_, index) =>
          makeTimelineRow({
            position: index + 1,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-${index}`),
            runId: activeRunId,
            title: null,
            content: "x".repeat(600),
          }),
        ),
        makeDynamicToolTimelineRow({
          position: 12,
          sourceThreadId: parentThreadId,
          sourceItemId: webhookToolItemId,
          runId: activeRunId,
          toolName: "schedule_task",
          toolInput: {
            prompt: "Triage {{body.action}}",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "",
                secret: "s3",
              },
            },
          },
          toolOutput: {
            webhookUrl: `https://relay.test/v1/hooks/0123456789abcdef/task-1/${webhookToken}`,
            path: `/api/hooks/task-1/${webhookToken}`,
            escaped: "/api/hooks/task-2/example".replaceAll("/", "\\/"),
            encoded: "/api/hooks/task-3/%41bc%44?test=1",
          },
        }),
        makeTimelineRow({
          position: 13,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: replyId,
          runId: activeRunId,
          title: null,
          content: { messageId: MessageId.make("reply"), text: reply },
        }),
      ];

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          const remaining = rows.filter(
            (candidate) =>
              candidate.position > (options.afterPosition ?? -1) &&
              candidate.position < (options.beforePosition ?? Infinity) &&
              (options.itemId === undefined || candidate.sourceItemId === options.itemId),
          );
          return Effect.succeed({
            items: remaining.slice(0, options.limit),
            totalItems: rows.length,
            hasMore: remaining.length > options.limit,
            hasEarlier: false,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const [maxCharsPerItem, expected] of [
          [2, ["a", "😀", "bc"]],
          [1, ["a", "😀", "b", "c"]],
        ] as const) {
          let textOffset = 0;
          for (const [index, text] of expected.entries()) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              itemId,
              textOffset,
              maxCharsPerItem,
            });
            textOffset += text.length;
            expect(result.items[0]).toMatchObject({
              text,
              textTruncated: index < expected.length - 1,
            });
            expect(result.items[0]?.nextTextOffset).toBe(
              index < expected.length - 1 ? textOffset : undefined,
            );
          }
        }
        for (const [maxCharsPerItem, expected] of [
          [1, { text: "😀", textTruncated: true, nextTextOffset: 3 }],
          [5, { text: "😀bc", textTruncated: false }],
        ] as const) {
          const midPair = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId,
            textOffset: 2,
            maxCharsPerItem,
          });
          expect(midPair.items[0]).toMatchObject(expected);
          if (!expected.textTruncated) {
            expect(midPair.items[0]?.nextTextOffset).toBeUndefined();
          }
        }
        const first = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
        });
        expect(first.items[1]).toMatchObject({
          text: "x".repeat(500),
          textTruncated: true,
          nextTextOffset: 500,
        });
        expect(first.items).toHaveLength(10);
        expect(first).toMatchObject({ nextPosition: 9, hasMore: true });
        const { items: _firstItems, ...firstEnvelope } = first;
        const firstHint = JSON.stringify(firstEnvelope);
        expect(firstHint).toContain("maxCharsPerItem");
        expect(firstHint).toContain("textOffset");

        expect(first.recentRuns.map((run) => run.ordinal)).toEqual([6]);
        expect("executedModel" in first.recentRuns[0]!).toBe(false);
        expect("pullRequests" in first.thread).toBe(false);
        expect("pullRequestCount" in first.thread).toBe(false);
        expect("openPullRequestCount" in first.thread).toBe(false);
        expect("lastTitleRegeneration" in first.thread).toBe(false);
        expect("pinned" in first.thread).toBe(false);
        expect("blockedOnThreadWait" in first.thread).toBe(false);
        expect("pendingBackgroundTasks" in first.thread).toBe(false);
        expect("earlierPosition" in first).toBe(false);
        expect("nextTextOffset" in first.items[0]!).toBe(false);

        const paged = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          beforePosition: 1,
        });
        expect(paged.recentRuns).toEqual([]);

        const explicit = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          runLimit: 4,
        });
        expect(explicit.recentRuns.map((run) => run.ordinal)).toEqual([6, 5, 4, 3]);

        const read = { threadId: parentThreadId, itemId: replyId, maxCharsPerItem: 1_500 };
        const page = (yield* service.readThread(makeScope(), read)).items[0]!;
        expect(page.text).toContain("冬も追加してください。\n\n<assistant_citations>");
        expect(page.text).not.toContain("t3-citation://");
        expect(page.textTruncated).toBe(true);
        const rest = yield* service.readThread(makeScope(), {
          ...read,
          textOffset: page.nextTextOffset!,
        });
        expect(rest.items[0]?.textTruncated).toBe(false);
        expect([page.text, rest.items[0]?.text].join("")).toBe(
          expandAssistantCitationsForProvider(reply),
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("readThread returns the newest items that fit the response budget", () =>
    Effect.gen(function* () {
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
      });
      // A long thread's newest 100 activity items, the read agents make most.
      const rows = Array.from({ length: 100 }, (_, position) =>
        makeTimelineRow({
          position,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: TurnItemId.make(`turn-item-mcp-long-${position}`),
          runId: activeRunId,
          title: null,
          content: "x".repeat(1_500),
        }),
      );
      const pageOptions: Array<unknown> = [];

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          pageOptions.push(options);
          return Effect.succeed({
            items: rows,
            totalItems: 3_000,
            hasMore: false,
            hasEarlier: true,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = {
          threadId: parentThreadId,
          view: "activity" as const,
          limit: 100,
          maxCharsPerItem: 1_500,
        };
        const result = yield* service.readThread(makeScope(), read);
        const fromStart = yield* service.readThread(makeScope(), { ...read, afterPosition: -1 });
        expect(pageOptions).toEqual([
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
          { afterPosition: -1, limit: 100, view: "activity" },
        ]);
        // Claude Code saves results over ~50k chars of this JSON to a file instead of showing them.
        expect(JSON.stringify(result).length).toBeLessThan(31_000);
        expect(result.items.length).toBeLessThan(100);
        expect(result.items.at(-1)?.position).toBe(99);
        expect(result.earlierPosition).toBe(result.items[0]?.position);
        expect(result.hasMore).toBe(false);
        expect(fromStart.items[0]?.position).toBe(0);
        expect(fromStart.hasMore).toBe(true);
        expect(fromStart.nextPosition).toBe(fromStart.items.at(-1)?.position);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "readThread keeps an activity page within an MCP client's output limit and pages the rest",
    () =>
      Effect.gen(function* () {
        let threadTitle = "Parent";
        const currentShell = () => makeShell({ threadId: parentThreadId, title: threadTitle });
        const currentProjection = () =>
          makeProjection(currentShell(), {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
          });
        const input = "echo hello\nprintf '😀'";
        const output = "😀a".repeat(30_000);
        const rows = Array.from({ length: 60 }, (_, position) =>
          makeTimelineRow({
            position,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-reasoning-${position}`),
            runId: activeRunId,
            // Command titles can carry a whole command.
            title: position === 1 ? "標".repeat(60_000) : null,
            content: position === 0 ? { input, output } : `${position} `.padEnd(3_000, "x"),
          }),
        );

        const layer = layerService({
          getTimelinePage: (_threadId, options) => {
            const after =
              options.itemId === undefined
                ? rows.filter((row) => row.position > (options.afterPosition ?? -1))
                : rows.filter((row) => row.sourceItemId === options.itemId);
            return Effect.succeed({
              items: after.slice(0, options.limit),
              totalItems: rows.length,
              hasMore: after.length > options.limit,
              hasEarlier: false,
            });
          },
          getThreadRecords: () => Effect.sync(currentProjection),
          getProjectThreadRecords: () => Effect.sync(currentProjection),
          getRunCount: () => Effect.succeed(1),
          getThreadShell: () => Effect.sync(currentShell),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const positions: Array<number> = [];
          let afterPosition: number | undefined;
          for (let page = 0; page < rows.length; page++) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              limit: 100,
              maxCharsPerItem: 1_500,
              afterPosition: afterPosition ?? -1,
            });
            // Claude Code rejects MCP results over 25k tokens; CJK text is about a token per char.
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
            if (page === 0) expect(result.hasMore).toBe(true);
            positions.push(...result.items.map((item) => item.position));
            if (!result.hasMore) break;
            afterPosition = result.nextPosition ?? undefined;
          }
          expect(positions).toEqual(rows.map((row) => row.position));

          const pages: Array<string> = [];
          const inputs: string[] = [];
          const outputs: string[] = [];
          let textOffset: number | null = 0;
          while (textOffset !== null) {
            const result: OrchestratorMcpThreadReadResult = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              itemId: rows[0]!.sourceItemId,
              textOffset,
              maxCharsPerItem: 50_000,
            });
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
            const [item] = result.items;
            expect(item?.text?.isWellFormed()).toBe(true);
            pages.push(item!.text!);
            inputs.push(item!.commandInput!);
            outputs.push(item!.commandOutput ?? "");
            textOffset = item!.nextTextOffset ?? null;
          }
          expect(pages.length).toBeGreaterThan(1);
          expect(pages.join("")).toBe(`$ ${input}\n${output}`);
          expect(inputs.join("")).toBe(input);
          expect(outputs.join("")).toBe(output);

          threadTitle = "標".repeat(30_000);
          const underHugeTitle = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId: rows[0]!.sourceItemId,
            maxCharsPerItem: 50_000,
          });
          expect(underHugeTitle.items[0]?.text?.length).toBeGreaterThan(1_000);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "requestSecret writes pasted values to real files and enforces fields card delivery policy",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const projection = () => {
          const card = dispatched.find((command) => command.type === "secret_request.record");
          return makeProjection(shell, {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId })],
            turnItems:
              card === undefined
                ? []
                : [
                    makeSecretRequestItem({
                      id: card.turnItemId,
                      threadId: parentThreadId,
                      runId: activeRunId,
                      secretStatus: "declined",
                    }),
                  ],
          });
        };
        const layer = layerService({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.sync(projection)
              : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) => Effect.succeed(threadId === parentThreadId ? shell : null),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return emptyDispatchResult;
            }),
        });
        const fields = [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password" },
        ];

        yield* Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const pasted = yield* service.requestSecret(makeScope(), {
            label: "Pixel PIN",
            reason: "Unlocks the test phone.",
            value: "482916",
            clientRequestId: "pin-1",
          });
          expect(pasted.status).toBe("saved");
          expect("file" in pasted && typeof pasted.file === "string").toBe(true);
          expect(JSON.stringify(pasted)).not.toContain("482916");
          if ("file" in pasted && pasted.file !== undefined) {
            expect(yield* fileSystem.readFileString(pasted.file)).toBe("482916");
          }
          expect(dispatched).toEqual([]);

          const asRef = yield* service
            .requestSecret(makeScope(), {
              label: "Pixel PIN",
              reason: "Unlocks the test phone.",
              value: "482916",
              delivery: "secretRef",
            })
            .pipe(Effect.flip);
          expect(asRef.code).toBe("invalid_request");
          expect(asRef.message).not.toContain("482916");

          for (const conflicting of [{ delivery: "secretRef" as const }, { value: "pw" }]) {
            const refused = yield* service
              .requestSecret(makeScope(), {
                label: "Staging login",
                reason: "Signs in the QA account.",
                fields,
                ...conflicting,
              })
              .pipe(Effect.flip);
            expect(refused.code).toBe("invalid_request");
          }
          expect(dispatched).toEqual([]);

          yield* service.requestSecret(makeScope(), {
            label: "Staging login",
            reason: "Signs in the QA account.",
            fields,
          });
          expect(dispatched[0]).toMatchObject({
            type: "secret_request.record",
            secretStatus: "pending",
            delivery: "file",
            fields,
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "requestSecret returns the unsaved note for a declined, cancelled or timed-out card",
    () =>
      Effect.gen(function* () {
        const outcomes = ["declined", "cancelled", "pending"] as const;
        const results = yield* Effect.forEach(outcomes, (outcome) => {
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
          const projection = () => {
            const card = dispatched.find((command) => command.type === "secret_request.record");
            return makeProjection(shell, {
              runs: [
                makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
              ],
              turnItems:
                card === undefined
                  ? []
                  : [
                      makeSecretRequestItem({
                        id: card.turnItemId,
                        threadId: parentThreadId,
                        runId: activeRunId,
                        secretStatus: outcome,
                      }),
                    ],
            });
          };
          let steerWaits = 0;
          const layer = layerService({
            getThreadRecords: () => Effect.sync(projection),
            getThreadShell: () => Effect.succeed(shell),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return emptyDispatchResult;
              }),
            awaitActiveSteerDelivery: () =>
              Effect.sync(() => {
                steerWaits += 1;
              }).pipe(Effect.andThen(Effect.never)),
          });
          return Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const request = yield* service
              .requestSecret(makeScope(), {
                label: "Staging password",
                reason: "Signs in the QA account.",
                delivery: "file",
                timeoutMs: 1_000,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust("2 seconds");
            const result = yield* Fiber.join(request);
            return {
              result,
              recorded: dispatched
                .filter((command) => command.type === "secret_request.record")
                .map((command) => command.secretStatus),
              steerWaits,
            };
          }).pipe(Effect.provide(layer));
        });

        expect(results).toEqual([
          {
            result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
            recorded: ["pending"],
            steerWaits: 0,
          },
          {
            result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
            recorded: ["pending"],
            steerWaits: 1,
          },
          {
            result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
            recorded: ["pending", "cancelled"],
            steerWaits: 0,
          },
        ]);
      }),
  );

  it.effect("requestSecret cancels its card when a steering restart supersedes the request", () =>
    Effect.gen(function* () {
      const originalRoot = NodeId.make("node-mcp-secret-root-original");
      const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      let steered = false;
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = () => {
        const card = dispatched.find(
          (
            command,
          ): command is Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "secret_request.record" }
          > => command.type === "secret_request.record" && command.secretStatus === "pending",
        );
        return makeProjection(shell, {
          runs: [
            makeRun({
              id: activeRunId,
              ordinal: 1,
              status: "running",
              rootNodeId: steered ? steeredRoot : originalRoot,
              activeAttemptId: RunAttemptId.make("attempt-mcp-secret-original"),
            }),
          ],
          turnItems:
            card === undefined
              ? []
              : [
                  makeSecretRequestItem({
                    id: card.turnItemId,
                    threadId: parentThreadId,
                    runId: activeRunId,
                    secretStatus: "pending",
                  }),
                ],
        });
      };
      const layer = layerService({
        getThreadRecords: () => Effect.sync(projection),
        getThreadShell: () => Effect.succeed(shell),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            // The user steers right after the card opens, replacing the run's root.
            if (command.type === "secret_request.record" && command.secretStatus === "pending") {
              steered = true;
            }
            return emptyDispatchResult;
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.requestSecret(makeScope(), {
          label: "Booking details",
          reason: "To check the passenger in.",
          timeoutMs: 60_000,
        });
        // The wait ended the moment its attempt was superseded instead of blocking
        // the agent's turn until the timeout, and the card closed with it.
        expect(result).toEqual({
          status: "cancelled",
          note: SECRET_REQUEST_UNSAVED_NOTE.cancelled,
        });
        const records = dispatched.filter((command) => command.type === "secret_request.record");
        expect(records.map((command) => command.secretStatus)).toEqual(["pending", "cancelled"]);
        expect(records.every((command) => command.nodeId === originalRoot)).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("requestSecret keeps a card pending for its ten-minute default", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const layer = layerService({
        getThreadRecords: () =>
          Effect.succeed(
            makeProjection(shell, {
              runs: [
                makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
              ],
            }),
          ),
        getThreadShell: () => Effect.succeed(shell),
        dispatch: (command) =>
          command.type === "secret_request.record"
            ? Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                Effect.andThen(Deferred.succeed(pending, undefined)),
                Effect.as(emptyDispatchResult),
              )
            : Effect.die("Unexpected command"),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(makeScope(), { label: "Token", reason: "Connect the account." })
          .pipe(Effect.forkChild);
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(600_000 - 1));
        expect(yield* Ref.get(statuses)).toEqual(["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        expect(yield* Fiber.join(waiting)).toMatchObject({ status: "timed_out" });
        expect(yield* Ref.get(statuses)).toEqual(["pending", "cancelled"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("requestSecret opens a new card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(activeRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: TurnItemId;
      }>();
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const layer = layerService({
        getThreadRecords: () =>
          Effect.map(Ref.get(runId), (id) =>
            makeProjection(shell, {
              runs: [makeRun({ id, ordinal: 1, status: "running", rootNodeId: taskId })],
            }),
          ),
        getThreadShell: () => Effect.succeed(shell),
        dispatch: (command) => {
          if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
          const { commandId, turnItemId, secretStatus } = command;
          return (
            secretStatus === "pending"
              ? Queue.offer(pending, { commandId, turnItemId })
              : Effect.void
          ).pipe(Effect.as(emptyDispatchResult));
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(makeScope(), {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          expect(yield* Fiber.join(call)).toMatchObject({ status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        expect(yield* ask).toEqual(first);
        yield* Ref.set(runId, RunId.make("run-mcp-later"));
        const later = yield* ask;
        expect(later.commandId).not.toBe(first.commandId);
        expect(later.turnItemId).not.toBe(first.turnItemId);
      }).pipe(Effect.provide(layer));
    }),
  );
});
