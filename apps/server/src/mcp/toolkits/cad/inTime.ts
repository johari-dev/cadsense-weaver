import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/**
 * What `effect` gives within that time, or null. It goes on by itself then: a save must run to its end, and a
 * disk that hangs holds up whoever would cut it off.
 */
export const inTime = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  waitMs: number,
) {
  const running = yield* Effect.forkDetach(effect, { startImmediately: true });
  return yield* Fiber.join(running).pipe(
    Effect.timeoutOrElse({
      duration: Math.max(0, waitMs),
      orElse: () => Effect.succeed(null),
    }),
  );
});
