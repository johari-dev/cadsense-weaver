import {
  type MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  OrchestrationV2RunStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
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

interface Requests {
  /**
   * The message that the running work is for: the last one that its agent has read. Not the newest one,
   * which can still be waiting for its turn. A subagent in the background works for the message it was
   * started for, also after that one's run. Null while nothing works, or when it cannot be found out.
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
    /** The run whose subagents still work after it. Undefined when those of several do, because nobody knows which one asks. */
    const runBehind = Effect.fnUntraced(function* (
      threadId: ThreadId,
      shell: OrchestrationV2ThreadShell | null,
    ) {
      const runIds = new Set(
        shell?.pendingBackgroundTasks?.flatMap((task) =>
          task.kind === "subagent" ? [task.runId] : [],
        ),
      );
      const [runId] = runIds;
      return runIds.size === 1 && runId ? yield* store.getRun(threadId, runId) : undefined;
    });
    const current = Effect.fn("CadRequests.current")(function* (threadId: ThreadId) {
      const shell = yield* store.getThreadShell(threadId);
      const run = shell?.activeRunId
        ? yield* store.getRun(threadId, shell.activeRunId)
        : yield* runBehind(threadId, shell);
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
      const ran = runs
        .filter(
          (run) =>
            began(run) &&
            (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) >= time),
        )
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .at(-1);
      const behind = ran
        ? undefined
        : yield* runBehind(threadId, yield* store.getThreadShell(threadId));
      // One that began only after the file was saved has nothing to do with it.
      const running = ran ?? (behind && began(behind) ? behind : undefined);
      return running === undefined ? null : yield* messageOf(threadId, running, time);
    }, orNobody);
    const textOf = (threadId: ThreadId, messageId: MessageId) =>
      store.getMessagesById(threadId, [messageId]).pipe(
        Effect.map((found) => found.get(messageId)?.text ?? null),
        Effect.orElseSucceed(() => null),
      );
    return { current, at, textOf };
  }),
);
