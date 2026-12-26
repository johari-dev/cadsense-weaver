import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as TurnNotes from "./TurnNotes.ts";

// Failures these guard against: a note that fails, breaks or hangs keeps a user's message from going out.
it.effect("gives the notes that come in time, and never fails or waits for the others", () =>
  Effect.gen(function* () {
    const notes = yield* TurnNotes.TurnNotes;
    yield* notes.signUp((threadId) => Effect.succeed(`first for ${threadId}`));
    yield* notes.signUp(() => Effect.succeed(null));
    yield* notes.signUp(() => Effect.die("broken"));
    yield* notes.signUp(() => {
      throw new Error("broken before it began");
    });
    // As a disk that hangs: nothing can interrupt it.
    yield* notes.signUp(() => Effect.uninterruptible(Effect.as(Effect.sleep("1 hour"), "late")));
    yield* notes.signUp(() => Effect.succeed("last"));
    const asked = yield* Effect.forkChild(notes.of(ThreadId.make("one")));
    yield* TestClock.adjust("3 seconds");
    expect(yield* Fiber.join(asked)).toEqual(["first for one", "last"]);
  }).pipe(Effect.provide(TurnNotes.layer)),
);
