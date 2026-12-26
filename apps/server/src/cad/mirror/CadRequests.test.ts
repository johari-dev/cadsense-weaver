import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as CadRequests from "./CadRequests.ts";

// Failures these guard against: an edit counts for a message that still waits for its turn; work that
// goes on after a restart or a usage limit counts for no message, or for a new one; an edit fails or
// hangs because the thread cannot be read.

const threadId = ThreadId.make("thread");
const run = (name: string, ordinal: number, fields: Partial<OrchestrationV2Run> = {}) =>
  ({
    id: RunId.make(name),
    ordinal,
    userMessageId: MessageId.make(`asked ${name}`),
    ...fields,
  }) as OrchestrationV2Run;

/** A message sent into a run while it works. The agent has read it, unless `readAt` is null. */
const steer = (name: string, runId: string, sentAt: number, readAt: number | null) => ({
  id: MessageId.make(name),
  runId: RunId.make(runId),
  createdAt: DateTime.makeUnsafe(sentAt),
  status: readAt === null ? "pending" : "completed",
  completedAt: readAt === null ? null : DateTime.makeUnsafe(readAt),
});

/** As the store does: the latest ones, and all with one of these statuses. */
const selected = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  filter: Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>[2],
) => {
  // Asked for by status alone, it knows nothing of the latest ones.
  const limit = filter?.latestRunLimit ?? (filter?.runStatuses ? 0 : runs.length);
  const latest = runs.toSorted((a, b) => b.ordinal - a.ordinal).slice(0, limit);
  return runs.filter((one) => latest.includes(one) || filter?.runStatuses?.includes(one.status));
};

const ask = <A>(
  question: (requests: Effect.Success<typeof CadRequests.CadRequests>) => Effect.Effect<A>,
  activeRunId: string | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
  steers: ReadonlyArray<ReturnType<typeof steer>> = [],
  onRuns: (filter: unknown) => void = () => {},
  background: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [],
) =>
  Effect.flatMap(CadRequests.CadRequests, question).pipe(
    Effect.provide(
      CadRequests.layer.pipe(
        Layer.provide(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadShell: () =>
              Effect.succeed({
                activeRunId: activeRunId && RunId.make(activeRunId),
                pendingBackgroundTasks: background,
              } as OrchestrationV2ThreadShell),
            getThreadRecords: (_threadId, [field], filter) => {
              if (field === "runs") onRuns(filter);
              return Effect.succeed(
                (field === "runs"
                  ? { runs: selected(runs, filter) }
                  : field === "messages"
                    ? {
                        messages: steers.filter(({ runId }) =>
                          filter?.messageRunIds?.includes(runId),
                        ),
                      }
                    : {
                        turnItems: steers.filter(
                          ({ id }) => id === filter?.firstUserMessageItemForMessageId,
                        ),
                      }) as never,
              );
            },
            getRun: (_threadId, runId) => Effect.succeed(runs.find(({ id }) => id === runId)),
          } as Partial<ProjectionStore.ProjectionStoreV2Shape> as ProjectionStore.ProjectionStoreV2Shape),
        ),
      ),
    ),
  );

const currentOf = (activeRunId: string | null, runs: ReadonlyArray<OrchestrationV2Run>) =>
  ask(({ current }) => current(threadId), activeRunId, runs);

it.effect("finds what was running when a file was saved, and nothing for a person's own save", () =>
  Effect.gen(function* () {
    const ran = (from: number, to: number | null) => ({
      startedAt: DateTime.makeUnsafe(from),
      completedAt: to === null ? null : DateTime.makeUnsafe(to),
    });
    const runs = [
      run("three", 3, ran(4_000, null)),
      run("one", 1, ran(1_000, 2_000)),
      run("two", 2, ran(2_000, 3_000)),
      run("four", 4, { status: "queued", startedAt: null, completedAt: null }),
    ];
    const at = (time: number) =>
      ask((requests) => requests.at(threadId, time), null, runs, [
        steer("also", "one", 1_200, 1_600),
      ]);
    expect(yield* at(1_500)).toBe("asked one");
    expect(yield* at(1_700)).toBe("also");
    expect(yield* at(2_500)).toBe("asked two");
    expect(yield* at(9_000)).toBe("asked three");
    expect(yield* at(500)).toBeNull();
    expect(yield* at(3_500)).toBeNull();
  }),
);

it.effect("finds the work under way behind any number of messages that wait", () =>
  Effect.gen(function* () {
    const working = {
      status: "running",
      startedAt: DateTime.makeUnsafe(1_000),
      completedAt: null,
    } as const;
    const waiting = { status: "queued", startedAt: null, completedAt: null } as const;
    const runs = [
      run("one", 1, working),
      ...Array.from({ length: 60 }, (_, index) => run(`later ${index}`, index + 2, waiting)),
    ];
    const at = (time: number, all: typeof runs) =>
      ask((requests) => requests.at(threadId, time), null, all);
    expect(yield* at(1_500, runs)).toBe("asked one");
    // It can have ended, and the next one begun, before anybody looks at the file.
    const [, , ...later] = runs;
    const ended = [
      run("one", 1, { ...working, status: "completed", completedAt: DateTime.makeUnsafe(1_600) }),
      run("two", 2, { ...working, status: "running", startedAt: DateTime.makeUnsafe(1_700) }),
      ...later,
    ];
    expect(yield* at(1_500, ended)).toBe("asked one");
    expect(yield* at(1_650, ended)).toBeNull();
    expect(yield* at(1_800, ended)).toBe("asked two");
    // In a long thread, a person's own save does not read all that ever ran.
    const old = Array.from({ length: 60 }, (_, index) =>
      run(`old ${index}`, index + 1, {
        ...working,
        status: "completed",
        completedAt: DateTime.makeUnsafe(1_100),
      }),
    );
    const asked: Array<unknown> = [];
    const save = ask(
      (requests) => requests.at(threadId, 5_000),
      null,
      old,
      [],
      (filter) => asked.push(filter),
    );
    expect(yield* save).toBeNull();
    expect(asked).toHaveLength(1);
  }),
);

it.effect("counts work for a message sent meanwhile once the agent has read it", () =>
  Effect.gen(function* () {
    const runs = [run("one", 1), run("two", 2, { restartContinuationOfRunId: RunId.make("one") })];
    const now = (...steers: ReadonlyArray<ReturnType<typeof steer>>) =>
      ask(({ current }) => current(threadId), "one", runs, steers);
    const unread = steer("third", "one", 3_000, null);
    expect(yield* now(unread)).toBe("asked one");
    const [first, second] = [
      steer("first", "one", 1_000, 1_100),
      steer("second", "one", 2_000, 2_100),
    ];
    expect(yield* now(first, second, unread)).toBe("second");
    // After a restart it goes on with the last thing that it was told.
    expect(yield* ask(({ current }) => current(threadId), "two", runs, [first, second])).toBe(
      "second",
    );
  }),
);

it.effect("counts work for a message that had the provider start over", () =>
  Effect.gen(function* () {
    // It is the run's own from then on, and the one that the run began with is only one of its messages.
    const runs = [
      run("one", 1),
      run("two", 2, {
        userMessageId: MessageId.make("over"),
        restartContinuationOfRunId: RunId.make("one"),
      }),
    ];
    const now = (...sent: ReadonlyArray<ReturnType<typeof steer>>) =>
      ask(({ current }) => current(threadId), "two", runs, sent);
    const [began, over] = [steer("began", "two", 1_000, 1_000), steer("over", "two", 2_000, null)];
    expect(yield* now(began, over)).toBe("over");
    expect(yield* now(began, over, steer("later", "two", 3_000, null))).toBe("over");
    expect(yield* now(began, over, steer("later", "two", 3_000, 3_100))).toBe("later");
    // Alone, it only goes on with what came before.
    expect(yield* now(over)).toBe("asked one");
  }),
);

it.effect("finds the message of the running work, not the newest one", () =>
  Effect.gen(function* () {
    const runs = [run("one", 1), run("two", 2, { status: "queued" })];
    expect(yield* currentOf("one", runs)).toBe("asked one");
    expect(yield* currentOf(null, runs)).toBeNull();
    // The list of runs can be behind.
    expect(yield* currentOf("three", runs)).toBeNull();
  }),
);

it.effect("follows work that only goes on back to the message it began with", () =>
  Effect.gen(function* () {
    const runs = [
      run("one", 1),
      run("two", 2, { restartContinuationOfRunId: RunId.make("one") }),
      run("three", 3, { usageLimitContinuationOfRunId: RunId.make("two") }),
      run("four", 4, { manualContinuationOfRunId: RunId.make("three") }),
      run("lost", 5, { restartContinuationOfRunId: RunId.make("gone") }),
      // Could never be, and must not go on for ever.
      run("loop", 6, { restartContinuationOfRunId: RunId.make("loop") }),
    ];
    for (const name of ["two", "three", "four"])
      expect(yield* currentOf(name, runs)).toBe("asked one");
    expect(yield* currentOf("lost", runs)).toBe("asked lost");
    expect(yield* currentOf("loop", runs)).toBe("asked loop");
  }),
);

// Failures: an edit of a subagent that works on after its run counts for no message, or for one of
// another subagent; it takes the place of the running work; any command in the background counts.
it.effect("counts work of a subagent in the background for the message it was started for", () =>
  Effect.gen(function* () {
    const ran = (from: number, to: number | null) => ({
      startedAt: DateTime.makeUnsafe(from),
      completedAt: to === null ? null : DateTime.makeUnsafe(to),
    });
    const runs = [
      run("one", 1, ran(1_000, 2_000)),
      run("two", 2, { ...ran(3_000, 4_000), restartContinuationOfRunId: RunId.make("one") }),
      run("three", 3, ran(5_000, 6_000)),
    ];
    const subagent = (runId: string | null) => ({
      kind: "subagent" as const,
      taskId: `task of ${runId}`,
      ...(runId !== null && { runId: RunId.make(runId) }),
    });
    const command = { ...subagent("three"), kind: "command" as const };
    const now = (
      activeRunId: string | null,
      ...background: ReadonlyArray<OrchestrationV2PendingBackgroundTask>
    ) => ask(({ current }) => current(threadId), activeRunId, runs, [], undefined, background);
    expect(yield* now(null, subagent("three"))).toBe("asked three");
    expect(yield* now(null, subagent("three"), subagent("three"), command)).toBe("asked three");
    // Its run only went on with what another message had begun.
    expect(yield* now(null, subagent("two"))).toBe("asked one");
    expect(yield* now("one", subagent("three"))).toBe("asked one");
    expect(yield* now(null, command)).toBeNull();
    // Nobody knows which of them asks, or what an older one was started for.
    expect(yield* now(null, subagent("one"), subagent("three"))).toBeNull();
    expect(yield* now(null, subagent("three"), subagent(null))).toBeNull();
    expect(yield* now(null, subagent(null))).toBeNull();
    expect(yield* now(null, subagent("gone"))).toBeNull();

    const at = (time: number, ...background: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
      ask((requests) => requests.at(threadId, time), null, runs, [], undefined, background);
    expect(yield* at(7_000, subagent("three"))).toBe("asked three");
    expect(yield* at(7_000, command)).toBeNull();
    // Saved before the subagent's run began, and while another one ran.
    expect(yield* at(4_500, subagent("three"))).toBeNull();
    expect(yield* at(1_500, subagent("three"))).toBe("asked one");
  }),
);
