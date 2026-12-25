import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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

const currentOf = (activeRunId: string | null, runs: ReadonlyArray<OrchestrationV2Run>) =>
  Effect.flatMap(CadRequests.CadRequests, ({ current }) => current(threadId)).pipe(
    Effect.provide(
      CadRequests.layer.pipe(
        Layer.provide(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadShell: () =>
              Effect.succeed({
                activeRunId: activeRunId && RunId.make(activeRunId),
              } as OrchestrationV2ThreadShell),
            getRun: (_threadId, runId) => Effect.succeed(runs.find(({ id }) => id === runId)),
          } as Partial<ProjectionStore.ProjectionStoreV2Shape> as ProjectionStore.ProjectionStoreV2Shape),
        ),
      ),
    ),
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
