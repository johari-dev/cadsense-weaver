import type { CadViewDirection, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

import { withInlineContext } from "./ContextHandoffDelivery.ts";

/** The turn that starts, in its thread. A turn that has to start again has the same run. */
export interface StartingTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly cadView?: CadViewDirection | undefined;
}

export interface Note {
  readonly text: string;
  /** Runs when the turn could not start with it. It may then start again without any notes. */
  readonly unsent?: Effect.Effect<void>;
}

/** What to tell the agent of a thread, or null for nothing. It is only read as the turn starts. */
export type TurnNote = (turn: StartingTurn) => Effect.Effect<Note | null>;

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
    readonly of: (turn: StartingTurn) => Effect.Effect<ReadonlyArray<Note>>;
  }
>()("t3/orchestration-v2/TurnNotes") {}

export const layer = Layer.sync(TurnNotes, () => {
  const notes: Array<TurnNote> = [];
  return TurnNotes.of({
    // oxlint-disable-next-line effecttsgo/effect-fn-opportunity -- it only adds to a list
    signUp: (note) => Effect.sync(() => void notes.push(note)),
    of: Effect.fn("TurnNotes.of")(function* (turn) {
      const all = yield* Effect.forEach(
        notes,
        (note) =>
          // On its own, because a disk that hangs would also hold up whoever stops waiting for it.
          Effect.forkDetach(Effect.suspend(() => note(turn))).pipe(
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

/**
 * The session, whose turns start with these notes ahead of the user's words. Without any, they start just as before.
 * What is stored and shown of the message stays the user's.
 */
export const sessionWith = (
  session: ProviderAdapterSessionRuntime,
  notes: Effect.Effect<ReadonlyArray<Note>>,
): ProviderAdapterSessionRuntime => {
  const startTurn: ProviderAdapterSessionRuntime["startTurn"] = (input) =>
    Effect.flatMap(notes, (all) => {
      if (all.length === 0) return session.startTurn(input);
      const words = input.message.text;
      const text = withInlineContext(all.map((note) => note.text).join("\n\n"), words);
      return session
        .startTurn({
          ...input,
          message: { ...input.message, text },
          inlineContextLength: text.length - words.length,
        })
        .pipe(
          Effect.onError(() =>
            Effect.forEach(all, ({ unsent }) => unsent ?? Effect.void, { discard: true }),
          ),
        );
    });
  // Not a plain copy: some fields say how the session is at the moment they are read.
  return Object.defineProperties({} as ProviderAdapterSessionRuntime, {
    ...Object.getOwnPropertyDescriptors(session),
    startTurn: { value: startTurn, enumerable: true },
  });
};
