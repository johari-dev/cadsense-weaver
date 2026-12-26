import {
  isOrchestrationV2WorkActive,
  type MessageId,
  type OrchestrationV2Run,
  OrchestrationV2RunStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type ProjectionRecordFilter,
  ProjectionStoreV2,
} from "../../orchestration-v2/ProjectionStore.ts";
import { ACTIVE_RUN_STATUSES } from "../../orchestration-v2/ThreadManagementService.ts";

/** The run that this one only goes on with, after a restart or a usage limit, or because the user said so. */
const continuedRun = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

/** A file is looked at soon after it was saved. More only wait for their turn. */
const RECENT_RUNS = 50;
/** All but those that still wait for their turn. */
const BEGUN = OrchestrationV2RunStatus.literals.filter((status) => status !== "queued");
/** A subagent that has not ended. */
const WORKING = ["pending", "running", "waiting"] as const;

interface Requests {
  /**
   * The message that the running work is for: the last one that its agent has read. Not the newest one,
   * which can still be waiting for its turn. A subagent that works on after that is for the message that it
   * was started for. Null while nothing works, or when it cannot be found out.
   */
  readonly current: (threadId: ThreadId) => Effect.Effect<MessageId | null>;
  /**
   * The same at a time in the past, in milliseconds. Null when nothing ran then, as for a file that a
   * person saved.
   */
  readonly at: (threadId: ThreadId, time: number) => Effect.Effect<MessageId | null>;
  /** What the message says. Null when it is gone. */
  readonly textOf: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<string | null>;
}

/** What the agent of a thread is working on. Nothing, unless `layer` is there to ask. */
export const CadRequests = Context.Reference<Requests>("t3/cad/mirror/CadRequests", {
  defaultValue: () => ({
    current: () => Effect.succeed(null),
    at: () => Effect.succeed(null),
    textOf: () => Effect.succeed(null),
  }),
});

export const layer = Layer.effect(
  CadRequests,
  Effect.gen(function* () {
    const store = yield* ProjectionStoreV2;
    const orNobody = Effect.catch((cause: unknown) =>
      Effect.logWarning("Nobody knows which message a CAD edit is for.", { cause }).pipe(
        Effect.as(null),
      ),
    );
    /** The last message sent into `run` while it worked, that its agent had read by `time`. */
    const readMeanwhile = Effect.fnUntraced(function* (
      threadId: ThreadId,
      run: OrchestrationV2Run,
      time: number,
    ) {
      const { messages } = yield* store.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [run.id],
        messageRoles: ["user"],
      });
      const newestFirst = messages
        .filter(({ createdAt }) => DateTime.toEpochMillis(createdAt) <= time)
        .toSorted(
          (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
        );
      for (const [index, { id }] of newestFirst.entries()) {
        // A message that has the provider start over becomes the run's own, beside the one it began with.
        if (id === run.userMessageId) return index < newestFirst.length - 1 ? id : null;
        const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
          firstUserMessageItemForMessageId: id,
        });
        const [item] = turnItems;
        const readAt = item?.status === "completed" ? item.completedAt : null;
        if (readAt && DateTime.toEpochMillis(readAt) <= time) return id;
      }
      return null;
    });
    /** The last message that the work of `run` is for. */
    const messageOf = Effect.fnUntraced(function* (
      threadId: ThreadId,
      started: OrchestrationV2Run,
      time = Infinity,
    ) {
      let run = started;
      while (true) {
        const read = yield* readMeanwhile(threadId, run, time);
        if (read !== null) return read;
        const id = continuedRun(run);
        const before = id && (yield* store.getRun(threadId, id));
        if (!before || before.ordinal >= run.ordinal) return run.userMessageId;
        run = before;
      }
    });
    /**
     * The message that the subagents were started for which worked at `time`, without a run. Null when that
     * is more than one message, because nobody knows which of them made an edit.
     */
    const messageOfSubagents = Effect.fnUntraced(function* (
      threadId: ThreadId,
      filter: Pick<ProjectionRecordFilter, "subagentStatuses" | "subagentRunIds">,
      time = Infinity,
    ) {
      const { subagents } = yield* store.getThreadRecords(threadId, ["subagents"], filter);
      const messages = new Set<MessageId | null>();
      for (const { origin, runId, status, startedAt, completedAt } of subagents) {
        // One of the app has a thread of its own, and so a part of its own.
        if (origin === "app_owned" || startedAt === null) continue;
        const began = DateTime.toEpochMillis(startedAt);
        const isWorking =
          completedAt === null
            ? isOrchestrationV2WorkActive(status)
            : DateTime.toEpochMillis(completedAt) >= time;
        if (began > time || !isWorking) continue;
        const run = runId && (yield* store.getRun(threadId, runId));
        messages.add(
          run && run.status !== "rolled_back" ? yield* messageOf(threadId, run, began) : null,
        );
      }
      const [only = null] = messages;
      return messages.size === 1 ? only : null;
    });
    const current = Effect.fn("CadRequests.current")(function* (threadId: ThreadId) {
      const shell = yield* store.getThreadShell(threadId);
      if (!shell?.activeRunId)
        return yield* messageOfSubagents(threadId, { subagentStatuses: WORKING });
      const run = yield* store.getRun(threadId, shell.activeRunId);
      return run === undefined ? null : yield* messageOf(threadId, run);
    }, orNobody);
    const at = Effect.fn("CadRequests.at")(function* (threadId: ThreadId, time: number) {
      const began = (run: OrchestrationV2Run) =>
        run.startedAt !== null && DateTime.toEpochMillis(run.startedAt) <= time;
      const recent = yield* store.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: RECENT_RUNS,
        // However many messages wait behind it.
        runStatuses: ACTIVE_RUN_STATUSES,
      });
      // With that many waiting, what ran then can have ended by now and be further back.
      const { runs } =
        recent.runs.length < RECENT_RUNS || recent.runs.some(began)
          ? recent
          : yield* store.getThreadRecords(threadId, ["runs"], { runStatuses: BEGUN });
      const running = runs
        .filter(
          (run) =>
            began(run) &&
            (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) >= time),
        )
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .at(-1);
      return running === undefined
        ? yield* messageOfSubagents(
            threadId,
            { subagentRunIds: runs.filter(began).map(({ id }) => id) },
            time,
          )
        : yield* messageOf(threadId, running, time);
    }, orNobody);
    const textOf = (threadId: ThreadId, messageId: MessageId) =>
      store.getMessagesById(threadId, [messageId]).pipe(
        Effect.map((found) => found.get(messageId)?.text ?? null),
        Effect.orElseSucceed(() => null),
      );
    return { current, at, textOf };
  }),
);
