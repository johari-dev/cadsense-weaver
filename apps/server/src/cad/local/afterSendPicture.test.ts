import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { originalPicture, latestPicture } from "./afterSendPicture.ts";

it("requires the whole original studio and robot, even when the worker reports no changed solids", () => {
  const original = { studio: "all bodies", robot: "all placements" };
  const rebuilt = { ...original, sameInputs: true, made: [], moved: [] };
  expect(originalPicture(original, rebuilt)).toBe(true);
  expect(originalPicture(original, { ...rebuilt, studio: "one unreported body differs" })).toBe(
    false,
  );
  expect(originalPicture(original, { ...rebuilt, robot: "one placement differs" })).toBe(false);
  expect(originalPicture(original, { ...rebuilt, robot: null })).toBe(false);
  expect(originalPicture(original, { ...rebuilt, sameInputs: false })).toBe(false);
});

it.effect(
  "finishes a short rebuild, skips queued sizes, and drops the answer even just before publication",
  () =>
    Effect.gen(function* () {
      const queue = yield* latestPicture();
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const drawn = yield* Deferred.make<void>();
      const next = yield* Deferred.make<void>();
      const ran: number[] = [],
        seen: number[] = [];
      const run = (value: number, wait: Effect.Effect<void>, done: Deferred.Deferred<void>) =>
        queue.submit((current) =>
          Effect.gen(function* () {
            ran.push(value);
            yield* Deferred.succeed(started, undefined);
            yield* wait;
            if (current()) seen.push(value);
            yield* Deferred.succeed(done, undefined);
          }),
        );
      yield* run(42, Deferred.await(finish), started);
      yield* Deferred.await(started);
      yield* run(45, Effect.void, started);
      yield* run(36, Effect.void, drawn);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(drawn);
      yield* run(60, Effect.void, next);
      yield* Deferred.await(next);
      expect(ran).toEqual([42, 36, 60]);
      expect(seen).toEqual([36, 60]);
    }),
);

it.effect("closing the chat interrupts even a hung preview and clears the pending value", () =>
  Effect.gen(function* () {
    const queue = yield* latestPicture();
    const started = yield* Deferred.make<void>();
    let stopped = false,
      ran = false;
    yield* queue.submit(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(
          Effect.sync(() => {
            stopped = true;
          }),
        ),
      ),
    );
    yield* Deferred.await(started);
    yield* queue.submit(() =>
      Effect.sync(() => {
        ran = true;
      }),
    );
    yield* queue.stop;
    expect(stopped).toBe(true);
    expect(ran).toBe(false);
  }),
);
