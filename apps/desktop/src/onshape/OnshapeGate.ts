import { OnshapeBlockedError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const isBlocked = Schema.is(OnshapeBlockedError);

/** How long to leave an endpoint alone when Onshape says its calls are used up, but not until when. */
export const DEFAULT_PAUSE_SECONDS = 60;

/** Stops calls to Onshape after it blocks or limits us, on both routes. */
export const make = () => {
  /** Ends only when the user acts, by opening Onshape or moving on there. */
  let stopped: OnshapeBlockedError | undefined;
  let timesActed = 0;
  /** Onshape counts calls per endpoint, so one that is used up does not stop the others. */
  const pausedUntil = new Map<string, number>();

  const pause = Effect.fnUntraced(function* (endpoint: string, seconds: number) {
    const until = (yield* Clock.currentTimeMillis) + seconds * 1000;
    pausedUntil.set(endpoint, Math.max(until, pausedUntil.get(endpoint) ?? 0));
  });

  /**
   * Runs `send` unless its endpoint is paused, and stops calls when it reports a block or a limit. A
   * block without an end does not, if the user acted while `send` ran: the next call finds out whether
   * it still holds. Nor does it replace an account that is out of calls, which lasts longer.
   */
  const attempt = Effect.fnUntraced(function* <A, E, R>(
    endpoint: string,
    send: Effect.Effect<A, E, R>,
  ) {
    const waitMs = (pausedUntil.get(endpoint) ?? 0) - (yield* Clock.currentTimeMillis);
    if (waitMs > 0) {
      return yield* new OnshapeBlockedError({
        reason: "limited",
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      });
    }
    const actedBefore = timesActed;
    return yield* send.pipe(
      Effect.tapError((error) => {
        if (!isBlocked(error)) return Effect.void;
        // Only a limit that names its end is about one endpoint. The rest are about the account.
        if (error.retryAfterSeconds !== undefined) return pause(endpoint, error.retryAfterSeconds);
        return Effect.sync(() => {
          if (timesActed === actedBefore && stopped?.reason !== "limited") stopped = error;
        });
      }),
    );
  });

  return {
    /** Runs `send` unless calls are stopped or its endpoint is paused. */
    guard: Effect.fnUntraced(function* <A, E, R>(endpoint: string, send: Effect.Effect<A, E, R>) {
      if (stopped !== undefined) return yield* stopped;
      return yield* attempt(endpoint, send);
    }),
    isBlocked: () => stopped?.reason === "blocked",
    /**
     * Runs `send` although the firewall has stopped calls, and lets them go on when Onshape answers it.
     * Only for a question that the user caused. An account that is out of calls stays stopped.
     */
    pastBlock: Effect.fnUntraced(function* <A, E, R>(
      endpoint: string,
      send: Effect.Effect<A, E, R>,
    ) {
      const before = stopped;
      if (before !== undefined && before.reason !== "blocked") return yield* before;
      const answer = yield* attempt(endpoint, send);
      if (stopped === before) stopped = undefined;
      return answer;
    }),
    /** Records a read's `x-rate-limit-remaining`. The apply route waits for the 429 instead. */
    remaining: (endpoint: string, remaining: string | null) =>
      Number.parseInt(remaining ?? "", 10) <= 0
        ? pause(endpoint, DEFAULT_PAUSE_SECONDS)
        : Effect.void,
    userActed: () => {
      timesActed += 1;
      stopped = undefined;
    },
  };
};
export type OnshapeGate = ReturnType<typeof make>;
