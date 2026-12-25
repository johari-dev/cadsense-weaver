import type { MessageId, OrchestrationV2Run, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

/** The run that this one only goes on with, after a restart or a usage limit, or because the user said so. */
const continuedRun = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

interface Requests {
  /**
   * The message that the running work goes back to. Not the newest one, which can still be waiting for
   * its turn. Null while nothing runs, or when it cannot be found out.
   */
  readonly current: (threadId: ThreadId) => Effect.Effect<MessageId | null>;
  /** What the message says. Null when it is gone. */
  readonly textOf: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<string | null>;
}

/** What the agent of a thread is working on. Nothing, unless `layer` is there to ask. */
export const CadRequests = Context.Reference<Requests>("t3/cad/mirror/CadRequests", {
  defaultValue: () => ({
    current: () => Effect.succeed(null),
    textOf: () => Effect.succeed(null),
  }),
});

export const layer = Layer.effect(
  CadRequests,
  Effect.gen(function* () {
    const store = yield* ProjectionStoreV2;
    const current = Effect.fn("CadRequests.current")(
      function* (threadId: ThreadId) {
        const shell = yield* store.getThreadShell(threadId);
        if (!shell?.activeRunId) return null;
        let run = yield* store.getRun(threadId, shell.activeRunId);
        for (let id = run && continuedRun(run); run && id; id = continuedRun(run)) {
          const before = yield* store.getRun(threadId, id);
          if (before === undefined || before.ordinal >= run.ordinal) break;
          run = before;
        }
        return run?.userMessageId ?? null;
      },
      Effect.catch((cause) =>
        Effect.logWarning("Nobody knows which message a CAD edit is for.", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    const textOf = (threadId: ThreadId, messageId: MessageId) =>
      store.getMessagesById(threadId, [messageId]).pipe(
        Effect.map((found) => found.get(messageId)?.text ?? null),
        Effect.orElseSucceed(() => null),
      );
    return { current, textOf };
  }),
);
