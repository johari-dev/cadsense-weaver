import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** What to tell the agent of a thread, or null for nothing. It is only read as the turn starts. */
export type TurnNote = (threadId: ThreadId) => Effect.Effect<string | null>;

/** So long a note may hold up the start of a turn. The turn is worth more than any note. */
const WAIT_MS = 1_500;

/**
 * What parts of the app tell an agent ahead of the user's message. They are built after the service that starts the
 * turns, so they sign up here, and the turn asks. A note that fails, breaks or takes too long is left out.
 */
export class TurnNotes extends Context.Service<
  TurnNotes,
  {
    readonly signUp: (note: TurnNote) => Effect.Effect<void>;
    readonly of: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/orchestration-v2/TurnNotes") {}

export const layer = Layer.sync(TurnNotes, () => {
  const notes: Array<TurnNote> = [];
  return TurnNotes.of({
    // oxlint-disable-next-line effecttsgo/effect-fn-opportunity -- it only adds to a list
    signUp: (note) => Effect.sync(() => void notes.push(note)),
    of: Effect.fn("TurnNotes.of")(function* (threadId) {
      const all = yield* Effect.forEach(
        notes,
        (note) =>
          // On its own, because a disk that hangs would also hold up whoever stops waiting for it.
          Effect.forkDetach(Effect.suspend(() => note(threadId))).pipe(
            Effect.flatMap((running) => Fiber.join(running)),
            Effect.timeoutOption(WAIT_MS),
            Effect.map(Option.getOrNull),
            Effect.catchCause((cause) =>
              Effect.logWarning("Left out a note for an agent.", { cause }).pipe(Effect.as(null)),
            ),
          ),
        { concurrency: "unbounded" },
      );
      return all.filter((note) => note !== null);
    }),
  });
});
