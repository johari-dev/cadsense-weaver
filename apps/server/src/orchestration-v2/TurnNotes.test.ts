import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type {
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";

import * as TurnNotes from "./TurnNotes.ts";

// Failures these guard against: a note that fails, breaks or hangs keeps a user's message from going out.
it.effect("gives the notes that come in time, and never fails or waits for the others", () =>
  Effect.gen(function* () {
    const notes = yield* TurnNotes.TurnNotes;
    yield* notes.signUp((threadId) => Effect.succeed({ text: `first for ${threadId}` }));
    yield* notes.signUp(() => Effect.succeed(null));
    yield* notes.signUp(() => Effect.die("broken"));
    yield* notes.signUp(() => {
      throw new Error("broken before it began");
    });
    // As a disk that hangs: nothing can interrupt it.
    yield* notes.signUp(() =>
      Effect.uninterruptible(Effect.as(Effect.sleep("1 hour"), { text: "late" })),
    );
    yield* notes.signUp(() => Effect.succeed({ text: "last" }));
    const asked = yield* Effect.forkChild(notes.of(ThreadId.make("one")));
    yield* TestClock.adjust("3 seconds");
    expect(yield* Fiber.join(asked)).toEqual([{ text: "first for one" }, { text: "last" }]);
  }).pipe(Effect.provide(TurnNotes.layer)),
);

it.effect("puts them ahead of the user's words, and leaves a turn alone that has none", () =>
  Effect.gen(function* () {
    const started: Array<ProviderAdapterTurnInput> = [];
    let phase = "starting";
    const session = {
      get providerSession() {
        return phase;
      },
      startTurn: (input: ProviderAdapterTurnInput) => Effect.sync(() => void started.push(input)),
    } as unknown as ProviderAdapterSessionRuntime;
    const input = { message: { text: "Make it wider" } } as unknown as ProviderAdapterTurnInput;
    yield* TurnNotes.sessionWith(session, Effect.succeed([])).startTurn(input);
    expect(started[0]).toBe(input);
    yield* TurnNotes.sessionWith(
      session,
      Effect.succeed([{ text: "one" }, { text: "two" }]),
    ).startTurn(input);
    const { message, inlineContextLength = 0 } = started[1]!;
    expect(message.text).toBe("one\n\ntwo\n\nUser message:\nMake it wider");
    const wrapped = TurnNotes.sessionWith(session, Effect.succeed([{ text: "one" }]));
    phase = "ready";
    expect(wrapped.providerSession).toBe("ready");
    // By this others find the user's own words again.
    expect(message.text.slice(inlineContextLength)).toBe("Make it wider");
  }),
);

it.effect("says that a note was sent only once the turn has started with it", () =>
  Effect.gen(function* () {
    let sent = 0;
    let start: Effect.Effect<void, string> = Effect.fail("signed out");
    const session = { startTurn: () => start } as unknown as ProviderAdapterSessionRuntime;
    const input = { message: { text: "Make it wider" } } as unknown as ProviderAdapterTurnInput;
    const { startTurn } = TurnNotes.sessionWith(
      session,
      Effect.succeed([{ text: "one", sent: Effect.sync(() => void sent++) }, { text: "two" }]),
    );
    yield* Effect.flip(startTurn(input));
    expect(sent).toBe(0);
    start = Effect.void;
    yield* startTurn(input);
    expect(sent).toBe(1);
  }),
);
