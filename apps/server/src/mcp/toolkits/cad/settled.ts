import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as CadMirror from "../../../cad/mirror/CadMirror.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { STILL_EDITING } from "./failures.ts";
import { partLag } from "./partLag.ts";

/** For all the waiting for edits in one call. */
const SETTLED_BY_MS = 35_000;

/**
 * Agents often ask for the result in the same moment as they edit, and mean the draft after it. Waits for those
 * edits before the draft is read. `early` is what to say when they take too long, `lag` is of the open part.
 */
export const settled = Effect.gen(function* () {
  const mirror = yield* CadMirror.CadMirror;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const startedAt = yield* Clock.currentTimeMillis;
  const wait = Effect.gen(function* () {
    const spentMs = (yield* Clock.currentTimeMillis) - startedAt;
    return yield* mirror.settled({ threadId: thread.threadId }).pipe(
      Effect.as(null),
      Effect.timeoutOrElse({
        duration: Math.max(0, SETTLED_BY_MS - spentMs),
        orElse: () => Effect.succeed(STILL_EDITING),
      }),
    );
  });
  const early = yield* wait;
  const lag = yield* partLag;
  // Again, because this call can be a moment ahead of the edit, which then began while the robot was asked.
  return { early: early ?? (yield* wait), lag };
});
